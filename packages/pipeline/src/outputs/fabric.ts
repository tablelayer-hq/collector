import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { FABRIC_RESOURCE, STORAGE_RESOURCE, tokenTenant, type TokenCredential } from './azure/index.ts';
import { outputSlug } from './columns.ts';
import { DestinationError, type OutputWriter, type WriteContext, type WriteReceipt } from './destination.ts';
import { exportResult } from './export.ts';
import { guardedFetch } from './guard.ts';
import { call } from './http.ts';

// The `fabric` destination: a Delta table in a Fabric Lakehouse, which Direct Lake
// semantic models read. The result is written as Parquet to the Lakehouse's Files area
// through OneLake (the ADLS Gen2 API: create, append, flush), then the Lakehouse "load
// table" API loads it into `<table>` in Overwrite mode, one Delta commit, so readers see
// the old table or the new one. Same identity as Power BI (the app registration's
// service principal or the managed identity) with Contributor on the workspace, and the
// tenant settings for service principals and for OneLake access from outside Fabric.

export interface FabricWriterOptions {
  workspaceId: string;
  lakehouseId: string;
  /** Folder under `Files/` for the Parquet files. */
  folder: string;
  /** Table names are `<tablePrefix><pipeline slug>`. */
  tablePrefix?: string | undefined;
  credential: TokenCredential;
  workDir: string;
  oneLakeUrl?: string | undefined;
  apiUrl?: string | undefined;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Gives up on the load after this long. */
  loadTimeoutMs?: number;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class FabricLakehouseWriter implements OutputWriter {
  readonly kind = 'fabric' as const;
  private readonly opts: FabricWriterOptions;
  private readonly oneLake: string;
  private readonly api: string;
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: FabricWriterOptions) {
    if (!GUID.test(opts.workspaceId) || !GUID.test(opts.lakehouseId)) throw new Error('fabric workspaceId and lakehouseId must be GUIDs');
    if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(opts.folder)) throw new Error('fabric folder must be a plain relative path (letters, digits, _ and -)');
    if (opts.tablePrefix !== undefined && !/^[a-z0-9_]{0,20}$/.test(opts.tablePrefix)) throw new Error('fabric tablePrefix must be lower-case letters, digits and _');
    this.opts = opts;
    this.oneLake = new URL(opts.oneLakeUrl ?? 'https://onelake.dfs.fabric.microsoft.com').origin;
    this.api = new URL(opts.apiUrl ?? 'https://api.fabric.microsoft.com').origin;
    this.fetch = guardedFetch([this.oneLake, this.api], opts.fetchImpl);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  origins(): string[] {
    return [this.oneLake, this.api];
  }

  /** Both tokens must come from one tenant: OneLake's (storage) and the Fabric API's. */
  readonly tenantId = async (): Promise<string> => {
    const storage = tokenTenant(await this.opts.credential.getToken(STORAGE_RESOURCE));
    const fabric = tokenTenant(await this.opts.credential.getToken(FABRIC_RESOURCE));
    return storage && storage === fabric ? storage : '';
  };

  async write(result: PipelineRunResult, _ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const slug = outputSlug(ctx.pipeline.id);
    const table = `${this.opts.tablePrefix ?? 'pl_'}${slug}`;
    const relativePath = `Files/${this.opts.folder}/${slug}/${ctx.pipeline.version}/${result.run}.parquet`;
    const body = await exportResult(result, 'parquet', this.opts.workDir);
    const common = { signal: ctx.signal, ...(this.opts.sleep ? { sleep: this.opts.sleep } : {}) };

    // OneLake: create the file, append the bytes, flush.
    const storageToken = await this.opts.credential.getToken(STORAGE_RESOURCE);
    const file = `${this.oneLake}/${this.opts.workspaceId}/${this.opts.lakehouseId}/${relativePath.split('/').map(encodeURIComponent).join('/')}`;
    await call(this.fetch, `${file}?resource=file`, 'onelake: create file', { ...common, method: 'PUT', token: storageToken, headers: { 'x-ms-version': '2023-11-03' }, ok: [201] });
    await call(this.fetch, `${file}?action=append&position=0`, 'onelake: append', { ...common, method: 'PATCH', token: storageToken, body, headers: { 'x-ms-version': '2023-11-03' }, ok: [202] });
    await call(this.fetch, `${file}?action=flush&position=${body.byteLength}`, 'onelake: flush', { ...common, method: 'PATCH', token: storageToken, headers: { 'x-ms-version': '2023-11-03' }, ok: [200] });

    // Lakehouse: load the file into the Delta table, replacing its rows.
    const fabricToken = await this.opts.credential.getToken(FABRIC_RESOURCE);
    const load = await call(this.fetch, `${this.api}/v1/workspaces/${this.opts.workspaceId}/lakehouses/${this.opts.lakehouseId}/tables/${table}/load`, 'fabric: load table', {
      ...common,
      method: 'POST',
      token: fabricToken,
      json: { relativePath, pathType: 'File', mode: 'Overwrite', recursive: false, formatOptions: { format: 'Parquet' } },
      ok: [200, 202],
    });
    if (load.status === 202) await this.waitFor(load, fabricToken, ctx.signal);
    else await load.body?.cancel();
    return { destination: 'fabric', kind: 'fabric', location: `${this.api}/v1/workspaces/${this.opts.workspaceId}/lakehouses/${this.opts.lakehouseId}/tables/${table}`, rows: result.rows.length };
  }

  /** Follows a long-running operation (Location, Retry-After) until it succeeds or fails. */
  private async waitFor(accepted: Response, token: string, signal: AbortSignal): Promise<void> {
    const location = accepted.headers.get('location');
    await accepted.body?.cancel();
    if (!location) throw new DestinationError('write_failed', 'fabric: load table was accepted without an operation to follow');
    // The guarded fetch refuses a Location outside the Fabric API's origin.
    const deadline = Date.now() + (this.opts.loadTimeoutMs ?? 10 * 60_000);
    let wait = Number(accepted.headers.get('retry-after')) || 2;
    for (;;) {
      await this.sleep(Math.min(wait, 30) * 1000);
      const res = await call(this.fetch, location, 'fabric: load status', { token, signal, ...(this.opts.sleep ? { sleep: this.opts.sleep } : {}) });
      const op = (await res.json().catch(() => ({}))) as { status?: string; error?: { errorCode?: string } };
      if (op.status === 'Succeeded') return;
      if (op.status === 'Failed' || op.status === 'Cancelled') throw new DestinationError('write_failed', `fabric: load table ${op.status.toLowerCase()}${op.error?.errorCode ? ` (${op.error.errorCode.slice(0, 80)})` : ''}`);
      if (Date.now() > deadline) throw new DestinationError('write_failed', 'fabric: load table did not finish in time');
      wait = Number(res.headers.get('retry-after')) || wait;
    }
  }
}
