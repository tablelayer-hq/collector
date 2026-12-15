import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { BlobContainer, STORAGE_RESOURCE, tokenTenant, type BlobAuth } from './azure/index.ts';
import { outputSlug } from './columns.ts';
import { exportResult, type FileFormat } from './export.ts';
import { guardedFetch, isLoopbackOrigin } from './guard.ts';
import { DestinationError, type OutputWriter, type WriteContext, type WriteReceipt } from './destination.ts';

// The `blob` destination: Parquet and/or CSV files in a container of the customer's
// storage account, at `<prefix>/<pipeline>/<version>/<run>.<ext>` plus `latest.<ext>`
// next to it. The install's managed identity needs Storage Blob Data Contributor on
// that container only. An account key is accepted for an emulator on loopback only.

export interface BlobWriterOptions {
  /** https://<account>.blob.core.windows.net, or http://127.0.0.1:10000/devstoreaccount1 for Azurite. */
  accountUrl: string;
  container: string;
  auth: BlobAuth;
  formats: FileFormat[];
  /** First path segment; `results` unless set. */
  prefix?: string;
  /** A directory the collector owns, for the export session's files. */
  workDir: string;
  fetchImpl?: typeof fetch;
}

const CONTENT_TYPE: Record<FileFormat, string> = { parquet: 'application/vnd.apache.parquet', csv: 'text/csv; charset=utf-8' };

export class BlobWriter implements OutputWriter {
  readonly kind = 'blob' as const;
  private readonly opts: BlobWriterOptions;
  private readonly container: BlobContainer;

  constructor(opts: BlobWriterOptions) {
    if (!opts.formats.length) throw new Error('a blob destination needs at least one format');
    if (opts.auth.kind === 'shared_key' && !isLoopbackOrigin(opts.accountUrl)) throw new Error('an account key is accepted only for an emulator on loopback; use the managed identity');
    this.opts = opts;
    const origin = new URL(opts.accountUrl).origin;
    this.container = new BlobContainer({ accountUrl: opts.accountUrl, container: opts.container, auth: opts.auth, fetchImpl: guardedFetch([origin], opts.fetchImpl) });
  }

  origins(): string[] {
    return [new URL(this.opts.accountUrl).origin];
  }

  /** With a token: the tenant it was issued in. An account key has no tenant, so there is nothing to check. */
  get tenantId(): (() => Promise<string>) | undefined {
    const auth = this.opts.auth;
    if (auth.kind !== 'token') return undefined;
    return async () => tokenTenant(await auth.credential.getToken(STORAGE_RESOURCE)) ?? '';
  }

  async write(result: PipelineRunResult, _ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const base = `${(this.opts.prefix ?? 'results').replace(/^\/+|\/+$/g, '')}/${outputSlug(ctx.pipeline.id)}/${ctx.pipeline.version}`;
    const metadata = { run: result.run, pipeline: outputSlug(ctx.pipeline.id), version: String(ctx.pipeline.version), rows: String(result.rows.length) };
    let location = '';
    try {
      for (const format of this.opts.formats) {
        ctx.signal.throwIfAborted();
        const body = await exportResult(result, format, this.opts.workDir);
        const name = `${base}/${result.run}.${format}`;
        await this.container.put(name, body, { contentType: CONTENT_TYPE[format], metadata });
        await this.container.put(`${base}/latest.${format}`, body, { contentType: CONTENT_TYPE[format], metadata });
        location ||= `${this.opts.accountUrl.replace(/\/+$/, '')}/${this.opts.container}/${name}`;
      }
    } catch (err) {
      if (err instanceof DestinationError) throw err;
      throw new DestinationError('write_failed', `blob ${this.opts.container}: ${(err as Error).message}`);
    }
    return { destination: 'blob', kind: 'blob', location, rows: result.rows.length };
  }
}
