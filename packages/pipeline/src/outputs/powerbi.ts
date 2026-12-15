import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { POWERBI_RESOURCE, tokenTenant, type TokenCredential } from './azure/index.ts';
import { cellValue, outputColumns, outputSlug, runSummary, type OutputColumn } from './columns.ts';
import type { OutputWriter, WriteContext, WriteReceipt } from './destination.ts';
import { guardedFetch } from './guard.ts';
import { call } from './http.ts';

// The `powerbi` destination: a push semantic model in a Power BI workspace (Pro or PPU,
// no Fabric capacity needed). One model per pipeline with two tables: `Result`, replaced
// on every run (delete all rows, then post the new ones in batches), and `Runs`, one row
// appended per run with its counts. App-only calls with the customer's app registration;
// access comes from the tenant setting "Service principals can call Fabric public APIs"
// (scoped to a security group) and Member or Contributor on the workspace, with no
// Entra API permission. Push-model limits: 10,000 rows per post, 75 columns per table.
//
// Between the delete and the last post a report may see a partial table; results are
// aggregates of a few rows, so the window is one or two calls long.

export interface PowerBiWriterOptions {
  workspaceId: string;
  /** Models are named `<prefix> <pipeline slug>`: one model per pipeline. */
  datasetPrefix: string;
  credential: TokenCredential;
  apiUrl?: string | undefined;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_ROWS_PER_POST = 10_000;
const MAX_COLUMNS = 75;
const RESULT_TABLE = 'Result';
const RUNS_TABLE = 'Runs';

type PbiType = 'Int64' | 'Double' | 'Decimal' | 'Boolean' | 'DateTime' | 'String';

function pbiType(c: OutputColumn): PbiType {
  switch (c.type) {
    case 'integer':
      return c.wide ? 'Double' : 'Int64';
    case 'double':
      return 'Double';
    case 'decimal':
      return 'Decimal';
    case 'boolean':
      return 'Boolean';
    case 'date':
    case 'timestamp':
      return 'DateTime';
    default:
      return 'String';
  }
}

const RUNS_COLUMNS: Array<{ name: string; dataType: PbiType }> = [
  { name: 'run', dataType: 'String' },
  { name: 'version', dataType: 'Int64' },
  { name: 'status', dataType: 'String' },
  { name: 'rows', dataType: 'Int64' },
  { name: 'warnings', dataType: 'Int64' },
  { name: 'started_at', dataType: 'DateTime' },
  { name: 'finished_at', dataType: 'DateTime' },
];

export class PowerBiWriter implements OutputWriter {
  readonly kind = 'powerbi' as const;
  private readonly opts: PowerBiWriterOptions;
  private readonly api: string;
  private readonly fetch: typeof fetch;

  constructor(opts: PowerBiWriterOptions) {
    if (!/^[0-9a-f-]{36}$/i.test(opts.workspaceId)) throw new Error('powerbi workspaceId must be the workspace GUID');
    if (opts.datasetPrefix.length > 100) throw new Error('powerbi datasetPrefix must be at most 100 characters');
    this.opts = opts;
    this.api = new URL(opts.apiUrl ?? 'https://api.powerbi.com').origin;
    this.fetch = guardedFetch([this.api], opts.fetchImpl);
  }

  origins(): string[] {
    return [this.api];
  }

  readonly tenantId = async (): Promise<string> => tokenTenant(await this.opts.credential.getToken(POWERBI_RESOURCE)) ?? '';

  private url(path: string): string {
    return `${this.api}/v1.0/myorg/groups/${encodeURIComponent(this.opts.workspaceId)}${path}`;
  }

  async write(result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const columns = outputColumns(result);
    if (columns.length > MAX_COLUMNS) throw new Error(`a push semantic model table takes at most ${MAX_COLUMNS} columns; the result has ${columns.length}`);
    // Labels are the column names people see; two equal labels fall back to the names.
    const titles = new Set(columns.map((c) => c.title.toLowerCase())).size === columns.length ? columns.map((c) => c.title.slice(0, 100)) : columns.map((c) => c.name);
    const resultTable = { name: RESULT_TABLE, columns: columns.map((c, i) => ({ name: titles[i]!, dataType: pbiType(c) })) };
    const runsTable = { name: RUNS_TABLE, columns: RUNS_COLUMNS };
    const name = powerBiDatasetName(this.opts.datasetPrefix, ctx.pipeline.id);
    const token = await this.opts.credential.getToken(POWERBI_RESOURCE);
    const common = { token, signal: ctx.signal, ...(this.opts.sleep ? { sleep: this.opts.sleep } : {}) };

    const list = (await (await call(this.fetch, this.url('/datasets'), 'powerbi: list models', common)).json()) as { value?: Array<{ id: string; name: string }> };
    let id = list.value?.find((d) => d.name === name)?.id;
    if (!id) {
      const created = await call(this.fetch, `${this.url('/datasets')}?defaultRetentionPolicy=None`, 'powerbi: create model', {
        ...common,
        method: 'POST',
        json: { name, defaultMode: 'Push', tables: [resultTable, runsTable] },
      });
      id = ((await created.json()) as { id: string }).id;
    } else {
      // Same columns or not, the table definition follows the result's.
      await call(this.fetch, this.url(`/datasets/${encodeURIComponent(id)}/tables/${RESULT_TABLE}`), 'powerbi: update table', { ...common, method: 'PUT', json: resultTable });
    }
    const table = (name: string) => this.url(`/datasets/${encodeURIComponent(id!)}/tables/${name}/rows`);
    await call(this.fetch, table(RESULT_TABLE), 'powerbi: clear rows', { ...common, method: 'DELETE' });
    const rows = result.rows.map((row) => Object.fromEntries(columns.map((c, i) => [titles[i]!, pbiValue(row[i] ?? null, c)])));
    for (let i = 0; i < rows.length; i += MAX_ROWS_PER_POST) {
      await call(this.fetch, table(RESULT_TABLE), 'powerbi: post rows', { ...common, method: 'POST', json: { rows: rows.slice(i, i + MAX_ROWS_PER_POST) } });
    }
    const s = runSummary(result, ledger, ctx.pipeline);
    await call(this.fetch, table(RUNS_TABLE), 'powerbi: post run', {
      ...common,
      method: 'POST',
      json: { rows: [{ run: s.run, version: s.version, status: s.status, rows: s.rows, warnings: s.warnings, started_at: s.startedAt, finished_at: s.finishedAt }] },
    });
    return { destination: 'powerbi', kind: 'powerbi', location: `${this.api}/v1.0/myorg/groups/${this.opts.workspaceId}/datasets/${id}`, rows: result.rows.length };
  }
}

/** Default name of a pipeline's model: `<prefix> <slug>`. */
export function powerBiDatasetName(prefix: string, pipelineId: string): string {
  return `${prefix} ${outputSlug(pipelineId)}`.trim();
}

function pbiValue(v: string | number | boolean | null, c: OutputColumn): string | number | boolean | null {
  const x = cellValue(v, c);
  if (x === null) return null;
  if (c.type === 'decimal' || (c.type === 'integer' && c.wide)) return Number(x);
  if (c.type === 'date') return `${String(x).slice(0, 10)}T00:00:00Z`;
  return x;
}
