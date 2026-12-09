import { scrubLiterals, type RawField } from '@ctx/policy';
import { readMetricViewYaml } from './semantic/metric-views.ts';
import { usageFromQueries } from './postgres.ts';
import {
  logicalTypeOf,
  type Connector,
  type ExtractOptions,
  type JoinEvidence,
  type JoinEvidenceInput,
  type RawArtifact,
  type RawDataset,
  type RawLineage,
  type RawSource,
  type RawUsage,
  type SqlValidation,
  type TestReport,
  CLIENT_TIMEOUT_GRACE_MS,
} from './types.ts';

// Databricks connector over the SQL Statement Execution API (plain HTTPS to a
// SQL warehouse, no driver). Catalog metadata comes from Unity Catalog's
// information_schema; lineage and usage from system tables when granted;
// statistics from a bounded sample when the policy allows scanning. Metric
// views arrive as artifacts, like any other semantic model.

export type DatabricksAuth = { type: 'token'; token: string } | { type: 'oauth'; clientId: string; clientSecret: string };

export interface DatabricksConfig {
  /** Workspace URL, e.g. https://dbc-1234.cloud.databricks.com */
  host: string;
  warehouseId: string;
  auth: DatabricksAuth;
  /** Rows sampled per table for column statistics in scan mode. */
  sampleRows?: number;
  statementTimeoutMs?: number;
  fetch?: typeof fetch;
}

type Row = Record<string, string | null>;

interface StatementResponse {
  statement_id: string;
  status: { state: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'CLOSED'; error?: { error_code?: string; message?: string } };
  manifest?: { schema?: { columns?: Array<{ name: string }> } };
  result?: { data_array?: Array<Array<string | null>>; next_chunk_internal_link?: string };
}

export class DatabricksError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

const TOP_K = 51;
const SYSTEM_SCHEMAS = new Set(['information_schema']);
/** In the comment of every metric view the export writes; only views carrying it are replaced. */
export const EXPORT_MARKER = '[managed by metric export]';
const ident = (s: string) => `\`${s.replace(/`/g, '``')}\``;
const qualified = (ns: string[], name: string) => [...ns, name].map(ident).join('.');
const lit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

export function databricksErrorClass(err: unknown): NonNullable<SqlValidation['errorClass']> {
  const text = `${(err as { code?: string })?.code ?? ''} ${err instanceof Error ? err.message : String(err)}`;
  if (/PARSE_SYNTAX_ERROR|SYNTAX/i.test(text)) return 'syntax';
  if (/TABLE_OR_VIEW_NOT_FOUND|UNRESOLVED_COLUMN|SCHEMA_NOT_FOUND|CATALOG_NOT_FOUND|UNRESOLVED_ROUTINE|NOT_FOUND/i.test(text)) return 'unknown_object';
  if (/PERMISSION_DENIED|INSUFFICIENT_PERMISSIONS|UNAUTHORIZED|FORBIDDEN/i.test(text)) return 'permission';
  if (/DATATYPE_MISMATCH|CAST_INVALID_INPUT|INVALID_TYPE/i.test(text)) return 'type';
  if (/TIMEOUT|CANCELED/i.test(text)) return 'timeout';
  return 'other';
}

/** Datasets and fields from the analyzed plan of `EXPLAIN EXTENDED` (best effort). */
export function referencedFromExplain(plan: string): { datasets: string[]; fields: string[] } {
  const datasets = new Set<string>();
  const fields = new Set<string>();
  for (const m of plan.matchAll(/Relation\s+([\w.`]+)\[([^\]]*)\]/g)) {
    const parts = m[1]!.replace(/`/g, '').split('.');
    const table = parts.slice(-2).join('.');
    datasets.add(table);
    for (const c of m[2]!.split(',')) {
      const col = c.trim().replace(/#\d+L?$/, '');
      if (/^\w+$/.test(col)) fields.add(`${parts[parts.length - 1]}.${col}`);
    }
  }
  return { datasets: [...datasets].sort(), fields: [...fields].sort() };
}

function coerce(value: string, logical: string): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === 'true';
  return value;
}

export class DatabricksConnector implements Connector {
  readonly kind = 'databricks' as const;
  readonly dialect = 'databricks' as const;
  private readonly host: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sampleRows: number;
  private readonly config: DatabricksConfig;
  private token: { value: string; expires: number } | null = null;

  constructor(config: DatabricksConfig) {
    this.config = config;
    this.host = config.host.replace(/\/+$/, '');
    if (!/^https:\/\//.test(this.host) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(this.host)) throw new Error('Databricks host must be an https:// workspace URL');
    this.fetch = config.fetch ?? fetch;
    this.timeoutMs = config.statementTimeoutMs ?? 120_000;
    this.sampleRows = Math.min(Math.max(config.sampleRows ?? 100_000, 1_000), 1_000_000);
  }

  async close(): Promise<void> {}

  private async bearer(): Promise<string> {
    const auth = this.config.auth;
    if (auth.type === 'token') return auth.token;
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    // OAuth machine-to-machine: client credentials for a service principal.
    const res = await this.fetch(`${this.host}/oidc/v1/token`, {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeoutMs + CLIENT_TIMEOUT_GRACE_MS),
      headers: { authorization: `Basic ${Buffer.from(`${auth.clientId}:${auth.clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials&scope=all-apis',
    });
    if (!res.ok) throw new DatabricksError(`OAuth token request failed (${res.status})`, 'UNAUTHORIZED');
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    this.token = { value: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }

  private async api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await this.fetch(`${this.host}${path}`, {
      method: init.method ?? 'GET',
      // A request that gets no answer fails as a timeout instead of holding the collector.
      signal: AbortSignal.timeout(this.timeoutMs + CLIENT_TIMEOUT_GRACE_MS),
      headers: { authorization: `Bearer ${await this.bearer()}`, 'content-type': 'application/json' },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = (() => {
        try {
          return JSON.parse(text) as { error_code?: string; message?: string };
        } catch {
          return {};
        }
      })();
      throw new DatabricksError(err.message ?? `HTTP ${res.status}`, err.error_code ?? (res.status === 401 || res.status === 403 ? 'PERMISSION_DENIED' : `HTTP_${res.status}`));
    }
    return JSON.parse(text) as T;
  }

  /** Runs one statement and returns its rows as objects; polls until done and follows result chunks. */
  async query(statement: string, timeoutMs = this.timeoutMs): Promise<Row[]> {
    const deadline = Date.now() + timeoutMs;
    let res = await this.api<StatementResponse>('/api/2.0/sql/statements', {
      method: 'POST',
      body: { warehouse_id: this.config.warehouseId, statement, wait_timeout: '30s', on_wait_timeout: 'CONTINUE', disposition: 'INLINE', format: 'JSON_ARRAY' },
    });
    let delay = 250;
    while (res.status.state === 'PENDING' || res.status.state === 'RUNNING') {
      if (Date.now() > deadline) {
        await this.api(`/api/2.0/sql/statements/${res.statement_id}/cancel`, { method: 'POST', body: {} }).catch(() => undefined);
        throw new DatabricksError('statement timed out', 'TIMEOUT');
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 5_000);
      res = await this.api<StatementResponse>(`/api/2.0/sql/statements/${res.statement_id}`);
    }
    if (res.status.state !== 'SUCCEEDED') throw new DatabricksError(res.status.error?.message ?? `statement ${res.status.state.toLowerCase()}`, res.status.error?.error_code ?? res.status.state);
    const cols = (res.manifest?.schema?.columns ?? []).map((c) => c.name);
    const rows: Row[] = [];
    let chunk = res.result;
    for (;;) {
      for (const r of chunk?.data_array ?? []) rows.push(Object.fromEntries(cols.map((c, i) => [c, r[i] ?? null])));
      if (!chunk?.next_chunk_internal_link) break;
      chunk = await this.api<NonNullable<StatementResponse['result']>>(chunk.next_chunk_internal_link);
    }
    return rows;
  }

  async test(): Promise<TestReport> {
    const can = async (sql: string) => this.query(sql, 60_000).then(() => true, () => false);
    try {
      await this.query('SELECT current_user() AS u', 60_000);
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: databricksErrorClass(err) };
    }
    const catalog = await can('SELECT 1 FROM system.information_schema.tables LIMIT 1');
    const usage = await can('SELECT 1 FROM system.query.history LIMIT 1');
    const lineage = await can('SELECT 1 FROM system.access.table_lineage LIMIT 1');
    const missing: string[] = [];
    if (!catalog) missing.push('USE CATALOG and BROWSE (or SELECT) on the included catalogs');
    if (!usage) missing.push('SELECT on system.query.history (usage)');
    if (!lineage) missing.push('SELECT on system.access.table_lineage (lineage)');
    missing.push('SELECT on included tables, for scan mode and join evidence (checked per table at snapshot time)');
    return { connected: true, features: { catalog, scan: catalog, usage: usage || lineage, explain: true }, missingGrants: missing };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const lines = [
      '-- Service principal for the metadata collector (Unity Catalog).',
      '-- Also give it CAN USE on the SQL warehouse (warehouse permissions in the workspace UI).',
      'GRANT USE CATALOG ON CATALOG :catalog TO `:principal`;',
      'GRANT USE SCHEMA ON SCHEMA :catalog.:schema TO `:principal`;',
      'GRANT BROWSE ON CATALOG :catalog TO `:principal`;',
      '-- Optional: lineage and usage from system tables.',
      'GRANT USE CATALOG ON CATALOG system TO `:principal`;',
      'GRANT USE SCHEMA ON SCHEMA system.access TO `:principal`;',
      'GRANT USE SCHEMA ON SCHEMA system.query TO `:principal`;',
      'GRANT SELECT ON TABLE system.access.table_lineage TO `:principal`;',
      'GRANT SELECT ON TABLE system.query.history TO `:principal`;',
    ];
    if (mode === 'scan') lines.push('-- Scan mode: aggregates over a bounded sample, join evidence.', 'GRANT SELECT ON SCHEMA :catalog.:schema TO `:principal`;');
    lines.push(
      '-- Optional: publish certified metrics as metric views into one schema (publish.metricViews in the collector config).',
      '-- The principal also needs SELECT on the tables the metrics read.',
      'GRANT USE SCHEMA ON SCHEMA :catalog.:target_schema TO `:principal`;',
      'GRANT CREATE TABLE ON SCHEMA :catalog.:target_schema TO `:principal`;',
    );
    return lines.join('\n');
  }

  private catalogFilter(options: ExtractOptions, column: string): string {
    const cats = [...new Set((options.include ?? []).map((p) => p[0]).filter((c): c is string => !!c))];
    return cats.length ? ` AND ${column} IN (${cats.map(lit).join(', ')})` : '';
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const is = 'system.information_schema';
    const schemata = await this.query(`SELECT catalog_name, schema_name, comment FROM ${is}.schemata WHERE schema_name <> 'information_schema'${this.catalogFilter(options, 'catalog_name')} ORDER BY 1, 2`);
    const included = schemata.filter((s) => !SYSTEM_SCHEMAS.has(s['schema_name']!) && s['catalog_name'] !== 'system' && selected([s['catalog_name']!, s['schema_name']!], options));
    const datasets: RawDataset[] = [];
    const artifacts: RawArtifact[] = [];
    const failedNamespaces: string[][] = [];
    for (const s of included) {
      const ns = [s['catalog_name']!, s['schema_name']!];
      try {
        const out = await this.extractSchema(ns, options);
        datasets.push(...out.datasets);
        artifacts.push(...out.artifacts);
      } catch {
        failedNamespaces.push(ns);
      }
    }
    const catalogs = [...new Set(included.map((s) => s['catalog_name']!))];
    return {
      namespaces: included.map((s) => ({ path: [s['catalog_name']!, s['schema_name']!], comment: s['comment'] ?? null })),
      datasets,
      lineage: await this.lineage(datasets).catch(() => []),
      usage: await this.usage(catalogs).catch(() => []),
      artifacts,
      failedNamespaces,
    };
  }

  private async extractSchema(ns: string[], options: ExtractOptions): Promise<{ datasets: RawDataset[]; artifacts: RawArtifact[] }> {
    const is = 'system.information_schema';
    const where = `table_catalog = ${lit(ns[0]!)} AND table_schema = ${lit(ns[1]!)}`;
    const tables = await this.query(`SELECT table_name, table_type, comment, last_altered FROM ${is}.tables WHERE ${where} ORDER BY table_name`);
    if (tables.length === 0) return { datasets: [], artifacts: [] };
    const columns = await this.query(`SELECT table_name, column_name, ordinal_position, full_data_type, is_nullable, comment FROM ${is}.columns WHERE ${where} ORDER BY table_name, ordinal_position`);
    // Unity Catalog keys are informational (not enforced), but they are what the owners declared.
    const keys = await this.query(
      `SELECT tc.table_name, tc.constraint_name, tc.constraint_type, k.column_name, k.ordinal_position,
              r.unique_constraint_catalog AS ref_catalog, r.unique_constraint_schema AS ref_schema, r.unique_constraint_name AS ref_constraint
       FROM ${is}.table_constraints tc
       JOIN ${is}.key_column_usage k ON k.constraint_catalog = tc.constraint_catalog AND k.constraint_schema = tc.constraint_schema AND k.constraint_name = tc.constraint_name
       LEFT JOIN ${is}.referential_constraints r ON r.constraint_catalog = tc.constraint_catalog AND r.constraint_schema = tc.constraint_schema AND r.constraint_name = tc.constraint_name
       WHERE tc.table_catalog = ${lit(ns[0]!)} AND tc.table_schema = ${lit(ns[1]!)} AND tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
       ORDER BY tc.table_name, tc.constraint_name, k.ordinal_position`,
    ).catch(() => [] as Row[]);
    // Columns of the referenced (primary or unique) constraints, to resolve foreign keys.
    const refCols = new Map<string, { table: string; ns: string[]; cols: string[] }>();
    const refNames = [...new Set(keys.filter((k) => k['ref_constraint']).map((k) => `${k['ref_catalog']}.${k['ref_schema']}.${k['ref_constraint']}`))];
    if (refNames.length) {
      const refs = await this.query(
        `SELECT constraint_catalog, constraint_schema, constraint_name, table_name, column_name FROM ${is}.key_column_usage
         WHERE concat_ws('.', constraint_catalog, constraint_schema, constraint_name) IN (${refNames.map(lit).join(', ')}) ORDER BY ordinal_position`,
      ).catch(() => [] as Row[]);
      for (const r of refs) {
        const key = `${r['constraint_catalog']}.${r['constraint_schema']}.${r['constraint_name']}`;
        const e = refCols.get(key) ?? { table: r['table_name']!, ns: [r['constraint_catalog']!, r['constraint_schema']!], cols: [] };
        e.cols.push(r['column_name']!);
        refCols.set(key, e);
      }
    }
    const metricViews = tables.filter((t) => t['table_type'] === 'METRIC_VIEW');
    const definitions = metricViews.length
      ? await this.query(`SELECT table_name, view_definition FROM ${is}.views WHERE ${where} AND table_name IN (${metricViews.map((t) => lit(t['table_name']!)).join(', ')})`).catch(() => [] as Row[])
      : [];

    const datasets: RawDataset[] = [];
    for (const t of tables.filter((x) => x['table_type'] !== 'METRIC_VIEW')) {
      const name = t['table_name']!;
      const type = (t['table_type'] ?? '').toUpperCase();
      const cons = keys.filter((k) => k['table_name'] === name);
      const byConstraint = new Map<string, Row[]>();
      for (const c of cons) byConstraint.set(c['constraint_name']!, [...(byConstraint.get(c['constraint_name']!) ?? []), c]);
      const group = (type2: string) => [...byConstraint.values()].filter((g) => g[0]!['constraint_type'] === type2);
      const ds: RawDataset = {
        namespace: ns,
        name,
        kind: type === 'VIEW' ? 'view' : type === 'MATERIALIZED_VIEW' ? 'materialized_view' : type === 'EXTERNAL' || type === 'FOREIGN' ? 'external' : type === 'STREAMING_TABLE' ? 'other' : 'table',
        rowCount: null,
        rowCountQuality: null,
        comment: t['comment'] ?? null,
        freshnessAt: t['last_altered'] ? new Date(t['last_altered']).toISOString() : null,
        keys: {
          primary: group('PRIMARY KEY')[0]?.map((c) => c['column_name']!) ?? [],
          unique: group('UNIQUE').map((g) => g.map((c) => c['column_name']!)),
          foreign: group('FOREIGN KEY').flatMap((g) => {
            const ref = refCols.get(`${g[0]!['ref_catalog']}.${g[0]!['ref_schema']}.${g[0]!['ref_constraint']}`);
            return ref ? [{ fields: g.map((c) => c['column_name']!), refNamespace: ref.ns, ref: ref.table, refFields: ref.cols }] : [];
          }),
        },
        fields: columns
          .filter((c) => c['table_name'] === name)
          .map((c): RawField => {
            const nativeType = (c['full_data_type'] ?? 'string').toLowerCase();
            return { name: c['column_name']!, ordinal: Number(c['ordinal_position'] ?? 0) + 1, nativeType, logicalType: logicalTypeOf(nativeType), nullable: c['is_nullable'] !== 'NO', comment: c['comment'] ?? null };
          }),
      };
      // Unity Catalog keeps no column statistics in information_schema: scan a bounded sample when allowed.
      if (options.scanAllowed && ds.kind !== 'view') await this.scanDataset(ds).catch(() => undefined);
      datasets.push(ds);
    }

    const artifacts: RawArtifact[] = [];
    for (const d of definitions) {
      const yaml = d['view_definition'];
      if (!yaml) continue;
      artifacts.push(...readMetricViewYaml(yaml, { path: `${ns.join('.')}.${d['table_name']}`, defaultNamespace: ns }).artifacts);
    }
    return { datasets, artifacts };
  }

  /** Exact row count (Delta answers it from metadata), column statistics from a sample. */
  private async scanDataset(ds: RawDataset): Promise<void> {
    const table = qualified(ds.namespace, ds.name);
    const [count] = await this.query(`SELECT count(*) AS n FROM ${table}`);
    const rows = Number(count?.['n'] ?? 0);
    ds.rowCount = rows;
    ds.rowCountQuality = 'exact';
    if (ds.fields.length === 0 || rows === 0) return;
    const sample = rows > this.sampleRows ? `(SELECT * FROM ${table} TABLESAMPLE (${this.sampleRows} ROWS) REPEATABLE (42))` : table;
    const quality = rows > this.sampleRows ? 'sampled' : 'exact';
    const comparable = (f: RawField) => !['json', 'binary', 'array', 'other'].includes(f.logicalType);
    const parts = ds.fields.flatMap((f, i) => {
      const c = ident(f.name);
      return [
        `count_if(${c} IS NULL) AS n${i}`,
        comparable(f) ? `approx_count_distinct(${c}) AS d${i}` : `NULL AS d${i}`,
        `avg(length(cast(${c} AS string))) AS l${i}`,
        comparable(f) ? `cast(min(${c}) AS string) AS lo${i}` : `NULL AS lo${i}`,
        comparable(f) ? `cast(max(${c}) AS string) AS hi${i}` : `NULL AS hi${i}`,
      ];
    });
    const [agg] = await this.query(`SELECT count(*) AS total, ${parts.join(', ')} FROM ${sample}`);
    if (!agg) return;
    const total = Number(agg['total'] ?? 0) || 1;
    for (const [i, f] of ds.fields.entries()) {
      const distinct = agg[`d${i}`] === null ? null : Number(agg[`d${i}`]);
      f.stats = { nullFraction: Number(agg[`n${i}`] ?? 0) / total, distinctCount: distinct, avgLength: agg[`l${i}`] === null ? null : Number(agg[`l${i}`]), quality: distinct !== null && quality === 'exact' ? 'estimated' : quality };
      f.rowCount = rows;
      const lo = agg[`lo${i}`];
      const hi = agg[`hi${i}`];
      if (lo != null && hi != null) f.range = { min: coerce(lo, f.logicalType) as string | number, max: coerce(hi, f.logicalType) as string | number };
      if (comparable(f) && distinct !== null && distinct <= TOP_K - 1) {
        const top = await this.query(`SELECT cast(${ident(f.name)} AS string) AS v, count(*) AS n FROM ${sample} WHERE ${ident(f.name)} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_K}`);
        f.topValues = top.map((r) => ({ v: coerce(r['v']!, f.logicalType), n: Number(r['n']) }));
      }
    }
  }

  /** Table-to-table lineage from the last 30 days of system.access.table_lineage, limited to extracted tables. */
  private async lineage(datasets: RawDataset[]): Promise<RawLineage[]> {
    if (datasets.length === 0) return [];
    const known = new Set(datasets.map((d) => [...d.namespace, d.name].join('.')));
    const rows = await this.query(
      `SELECT DISTINCT source_table_full_name AS s, target_table_full_name AS t FROM system.access.table_lineage
       WHERE event_time >= current_timestamp() - INTERVAL 30 DAYS AND source_table_full_name IS NOT NULL AND target_table_full_name IS NOT NULL`,
    );
    const ref = (full: string) => {
      const p = full.split('.');
      return { namespace: p.slice(0, -1), name: p[p.length - 1]! };
    };
    return rows.filter((r) => known.has(r['s']!) && known.has(r['t']!) && r['s'] !== r['t']).map((r) => ({ from: ref(r['s']!), to: ref(r['t']!), via: 'query_log' as const, fields: [] }));
  }

  /**
   * Usage from the last 30 days of query history. Statement texts stay in memory;
   * only table, field and function names and counts are kept (no literals).
   */
  private async usage(catalogs: string[]): Promise<RawUsage[]> {
    const rows = await this.query(
      `SELECT statement_text AS q, count(*) AS n FROM system.query.history
       WHERE start_time >= current_timestamp() - INTERVAL 30 DAYS AND statement_type = 'SELECT' AND execution_status = 'FINISHED'
       GROUP BY 1 ORDER BY 2 DESC LIMIT 5000`,
    );
    const out: RawUsage[] = [];
    for (const catalog of catalogs) {
      const prefix = new RegExp(`\\b\`?${catalog.replace(/[^\w]/g, '')}\`?\\.`, 'g');
      const queries = rows.filter((r) => r['q']?.includes(catalog)).map((r) => ({ text: r['q']!.replace(/`/g, '').replace(prefix, ''), calls: Number(r['n'] ?? 1) }));
      out.push(...usageFromQueries(catalog, queries));
    }
    return out;
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const l = qualified(input.left.dataset.namespace, input.left.dataset.name);
    const r = qualified(input.right.dataset.namespace, input.right.dataset.name);
    const tuple = (cols: string[], alias: string) => (cols.length === 1 ? `cast(${alias}.${ident(cols[0]!)} AS string)` : `concat_ws('\\u0001', ${cols.map((c) => `cast(${alias}.${ident(c)} AS string)`).join(', ')})`);
    const notNull = (cols: string[], alias: string) => cols.map((c) => `${alias}.${ident(c)} IS NOT NULL`).join(' AND ');
    const n = Math.max(1, Math.min(Math.floor(input.sampleSize), 100_000));
    const seed = String(Math.floor(input.seed));
    const [res] = await this.query(
      `WITH l AS (SELECT DISTINCT ${tuple(input.left.fields, 'a')} AS k FROM ${l} a WHERE ${notNull(input.left.fields, 'a')}),
            ls AS (SELECT k FROM l ORDER BY md5(concat(k, '${seed}')) LIMIT ${n}),
            rv AS (SELECT ${tuple(input.right.fields, 'b')} AS k FROM ${r} b WHERE ${notNull(input.right.fields, 'b')})
       SELECT (SELECT count(*) FROM ls) AS total,
              (SELECT count(*) FROM ls WHERE k IN (SELECT k FROM rv)) AS matched,
              (SELECT count(DISTINCT k) FROM rv) AS r_distinct,
              (SELECT count(*) FROM rv) AS r_rows,
              (SELECT count(*) FROM l) AS l_distinct`,
    );
    const total = Number(res?.['total'] ?? 0);
    const matched = Number(res?.['matched'] ?? 0);
    const rRows = Number(res?.['r_rows'] ?? 0);
    return {
      containment: total ? matched / total : 0,
      sampleSize: total,
      matched,
      targetUniqueness: rRows ? Number(res?.['r_distinct'] ?? 0) / rRows : 0,
      quality: Number(res?.['l_distinct'] ?? 0) <= n ? 'exact' : 'sampled',
    };
  }

  /**
   * Creates or replaces one metric view in `target`. A view that exists without the
   * export marker in its comment was made by someone else and is never replaced.
   */
  async publishMetricView(target: { catalog: string; schema: string }, view: { name: string; yaml: string; comment: string }): Promise<{ view: string; action: 'created' | 'replaced' }> {
    if (view.yaml.includes('$$')) throw new DatabricksError('metric view YAML must not contain $$', 'INVALID_PARAMETER_VALUE');
    const fqn = [target.catalog, target.schema, view.name].map(ident).join('.');
    const existing = await this.query(
      `SELECT table_type, comment FROM ${ident(target.catalog)}.information_schema.tables WHERE table_schema = ${lit(target.schema)} AND table_name = ${lit(view.name)}`,
      60_000,
    );
    const current = existing[0];
    if (current && !(current['comment'] ?? '').includes(EXPORT_MARKER)) {
      throw new DatabricksError(`${target.catalog}.${target.schema}.${view.name} exists and was not created by this export; rename or drop it`, 'ALREADY_EXISTS');
    }
    const comment = `${view.comment} ${EXPORT_MARKER}`.trim();
    await this.query(`CREATE OR REPLACE VIEW ${fqn} COMMENT ${lit(comment)} WITH METRICS LANGUAGE YAML AS $$\n${view.yaml}\n$$`);
    return { view: `${target.catalog}.${target.schema}.${view.name}`, action: current ? 'replaced' : 'created' };
  }

  async validateSql(sql: string, timeoutMs: number): Promise<SqlValidation> {
    const body = sql.trim().replace(/;\s*$/, '');
    // One statement only (the Statement API refuses more); EXPLAIN analyses it without running it.
    if (body.includes(';')) return { status: 'fail', errorClass: 'syntax', message: 'one statement expected', referenced: { datasets: [], fields: [] } };
    try {
      const rows = await this.query(`EXPLAIN EXTENDED ${body}`, Math.min(timeoutMs, 60_000));
      const plan = rows.map((r) => Object.values(r).join('\n')).join('\n');
      // Spark reports analysis errors inside the plan text instead of failing the statement.
      const error = /^Error occurred during query planning:\s*\n?(.*)$/m.exec(plan) ?? /\[(?:TABLE_OR_VIEW_NOT_FOUND|UNRESOLVED_COLUMN|PARSE_SYNTAX_ERROR|DATATYPE_MISMATCH)[^\]]*\].*$/m.exec(plan);
      if (error) {
        const message = error[1] ?? error[0];
        return { status: 'fail', errorClass: databricksErrorClass(new Error(error[0])), message: scrubLiterals(message), referenced: { datasets: [], fields: [] } };
      }
      return { status: 'pass', referenced: referencedFromExplain(plan) };
    } catch (err) {
      return { status: 'fail', errorClass: databricksErrorClass(err), message: scrubLiterals(err instanceof Error ? err.message : String(err)), referenced: { datasets: [], fields: [] } };
    }
  }
}
