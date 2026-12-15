import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { GRAPH_RESOURCE, tokenTenant, type TokenCredential } from './azure/index.ts';
import { outputSlug, runSummary } from './columns.ts';
import type { OutputWriter, WriteContext, WriteReceipt } from './destination.ts';
import { guardedFetch } from './guard.ts';
import { call } from './http.ts';
import { buildXlsx } from './xlsx.ts';

// The `sharepoint` destination: the result as an .xlsx workbook dropped into a folder of
// one SharePoint site (or a OneDrive), through Microsoft Graph with an app-only token.
// The customer's app registration holds the application permission Sites.Selected and
// a `write` grant on that one site only, which an admin gives once: no tenant-wide file
// access. Files: `<folder>/<pipeline>/<pipeline>-<run>.xlsx`, and `<pipeline>.xlsx`
// replaced on every run, so a workbook linked to it stays current.

export interface SharePointWriterOptions {
  /** The site id (`<host>,<site-collection-id>,<web-id>`), as Graph returns it. */
  siteId: string;
  /** A document library other than the site's default one. */
  driveId?: string | undefined;
  /** Folder path inside the library, such as `Metrics`. Created when missing. */
  folder: string;
  credential: TokenCredential;
  /** Graph's origin; a national cloud sets its own. */
  graphUrl?: string | undefined;
  fetchImpl?: typeof fetch;
}

/** Graph's simple upload takes up to 250 MB; a result is far below that. */
const SIMPLE_UPLOAD_MAX = 250 * 1024 * 1024;

export class SharePointWriter implements OutputWriter {
  readonly kind = 'sharepoint' as const;
  private readonly opts: SharePointWriterOptions;
  private readonly graph: string;
  private readonly fetch: typeof fetch;

  constructor(opts: SharePointWriterOptions) {
    if (!/^[A-Za-z0-9.,:_-]{3,300}$/.test(opts.siteId)) throw new Error('sharepoint siteId does not look like a Graph site id');
    if (opts.folder.split('/').some((s) => s === '..' || s === '.')) throw new Error('sharepoint folder may not contain . or .. segments');
    this.opts = opts;
    this.graph = new URL(opts.graphUrl ?? 'https://graph.microsoft.com').origin;
    this.fetch = guardedFetch([this.graph], opts.fetchImpl);
  }

  origins(): string[] {
    return [this.graph];
  }

  readonly tenantId = async (): Promise<string> => tokenTenant(await this.opts.credential.getToken(GRAPH_RESOURCE)) ?? '';

  private itemUrl(path: string): string {
    const drive = this.opts.driveId ? `drives/${encodeURIComponent(this.opts.driveId)}` : `sites/${encodeURIComponent(this.opts.siteId)}/drive`;
    const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    return `${this.graph}/v1.0/${drive}/root:/${encoded}:/content`;
  }

  async write(result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const body = buildXlsx(result, runSummary(result, ledger, ctx.pipeline));
    if (body.byteLength > SIMPLE_UPLOAD_MAX) throw new Error('the workbook is larger than a simple upload takes');
    const slug = outputSlug(ctx.pipeline.id);
    const folder = `${this.opts.folder.replace(/^\/+|\/+$/g, '')}/${slug}`;
    const token = await this.opts.credential.getToken(GRAPH_RESOURCE);
    const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const put = async (name: string) => {
      const res = await call(this.fetch, this.itemUrl(`${folder}/${name}`), `sharepoint upload of ${name}`, { method: 'PUT', token, body, contentType, signal: ctx.signal });
      return ((await res.json().catch(() => ({}))) as { webUrl?: string }).webUrl;
    };
    const webUrl = await put(`${slug}-${result.run}.xlsx`);
    await put(`${slug}.xlsx`);
    return { destination: 'sharepoint', kind: 'sharepoint', location: webUrl ?? `${folder}/${slug}-${result.run}.xlsx`, rows: result.rows.length };
  }
}
