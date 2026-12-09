import pg from 'pg';
import { scrubLiterals, type RawField } from '@ctx/policy';
import { errorClassOf, pgSourceErrorClass, pgTimeouts, usageFromQueries } from './postgres.ts';
import {
  logicalTypeOf,
  type Connector,
  type SourceTimeouts,
  type DatasetRef,
  type ExtractOptions,
  type JoinEvidence,
  type JoinEvidenceInput,
  type RawDataset,
  type RawSource,
  type RawUsage,
  type SqlValidation,
  type TestReport,
} from './types.ts';
import type { LogicalType } from '@ctx/protocol';

// Amazon Redshift connector over the Postgres wire protocol. Metadata comes from
// the SVV_ALL_* views (local, Spectrum and datashare schemas), keys from
// pg_constraint, row estimates from SVV_TABLE_INFO. Redshift keeps no column
// statistics readable by users, so column stats exist only in scan mode, over a
// bounded sample. Usage comes from SYS_QUERY_HISTORY or STL_QUERY. No lineage:
// Redshift records none that maps queries to target tables reliably.
// Queries avoid array parameters and row constructors: the leader node and
// compute nodes accept neither consistently.

export interface RedshiftConfig extends SourceTimeouts {
  connectionString: string;
}

const SYSTEM_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'pg_toast', 'pg_internal', 'pg_automv', 'pg_auto_copy', 'pg_mv', 'pg_s3', 'catalog_history']);
const TOP_K = 51; // one more than the payload limit, so "more than 50" is detectable
// Redshift has no TABLESAMPLE. ORDER BY RANDOM() LIMIT n reads the projected
// columns once (columnar, so only those) and keeps a top-n heap per slice; it
// gives a uniform sample where a RANDOM() < p filter would need a row estimate.
const SAMPLE_ROWS = 10_000;
const USAGE_DAYS = 30;

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Native Redshift type to logical type; covers the types logicalTypeOf does not know. */
export function redshiftLogicalType(nativeType: string): LogicalType {
  const t = nativeType.trim().toLowerCase();
  if (/^super\b/.test(t)) return 'json';
  if (/^(varbyte|varbinary|binary varying)\b/.test(t)) return 'binary';
  if (/^(timetz|time with time zone|time without time zone)\b/.test(t)) return 'time';
  if (/^(timestamptz|timestamp with time zone|timestamp without time zone)\b/.test(t)) return 'timestamp';
  if (/^(bpchar|nchar|nvarchar|national character)\b/.test(t)) return 'string';
  if (/^(geometry|geography|hllsketch|interval|intervaly2m|intervald2s)\b/.test(t)) return 'other';
  return logicalTypeOf(t);
}

/**
 * pg options for SSL: on and verified unless the connection string sets SSL itself.
 * `ssl=false` is removed from the string because pg reads it as the truthy string "false".
 */
export function redshiftSslOptions(connectionString: string): { connectionString: string; ssl?: false | { rejectUnauthorized: true } } {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return { connectionString, ssl: { rejectUnauthorized: true } };
  }
  const mode = url.searchParams.get('sslmode')?.toLowerCase();
  const flag = url.searchParams.get('ssl')?.toLowerCase();
  if (mode === 'disable' || flag === 'false' || flag === '0') {
    url.searchParams.delete('sslmode');
    url.searchParams.delete('ssl');
    return { connectionString: url.toString(), ssl: false };
  }
  if (mode !== undefined || flag !== undefined) return { connectionString };
  return { connectionString, ssl: { rejectUnauthorized: true } };
}

/** "character varying" + 256 → "character varying(256)"; leaves types that already carry modifiers alone. */
function nativeTypeOf(c: { data_type: string; character_maximum_length: number | string | null; numeric_precision: number | string | null; numeric_scale: number | string | null }): string {
  const t = c.data_type.trim();
  if (t.includes('(') || t.includes('<')) return t;
  if (c.character_maximum_length !== null && /^(character|char|varchar|nchar|nvarchar|bpchar|varbyte|binary varying)/i.test(t)) return `${t}(${Number(c.character_maximum_length)})`;
  if (c.numeric_precision !== null && /^(numeric|decimal)$/i.test(t)) return `${t}(${Number(c.numeric_precision)},${Number(c.numeric_scale ?? 0)})`;
  return t;
}

function coerce(value: string, logical: LogicalType): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === 'true' || value === 't';
  return value;
}

/** Redshift prints timestamps without a zone ("2024-01-02 10:00:00"); they are UTC, not local time. */
function toIso(value: string | number | boolean, logical: LogicalType): string | number {
  if (typeof value === 'boolean') return String(value);
  if ((logical === 'timestamp' || logical === 'date') && typeof value === 'string') {
    let s = value.trim().replace(' ', 'T');
    if (logical === 'timestamp') s = /([+-]\d\d)$/.test(s) ? `${s}:00` : /([+-]\d\d:\d\d|Z)$/.test(s) ? s : `${s}Z`;
    const d = new Date(logical === 'date' ? `${s.slice(0, 10)}T00:00:00Z` : s);
    if (!Number.isNaN(d.getTime())) return logical === 'date' ? d.toISOString().slice(0, 10) : d.toISOString();
  }
  return value;
}

/** How a column is projected into the sample: the value, its length, or only whether it is null. */
type Shape = 'string' | 'ordered' | 'boolean' | 'opaque';
function shapeOf(logical: LogicalType): Shape {
  if (logical === 'string') return 'string';
  if (logical === 'boolean') return 'boolean';
  if (logical === 'integer' || logical === 'number' || logical === 'date' || logical === 'timestamp' || logical === 'time') return 'ordered';
  return 'opaque';
}

/** Redshift cannot cast BOOLEAN to VARCHAR. Strings stay uncast: ::varchar would truncate at 256. */
function valueExpr(col: string, shape: Shape): string {
  if (shape === 'boolean') return `CASE WHEN ${col} THEN 'true' WHEN NOT ${col} THEN 'false' END`;
  if (shape === 'ordered') return `${col}::varchar`;
  return col;
}

/** Haas-Stokes Duj1, the estimator Postgres ANALYZE uses: n sampled non-null values, d distinct, f1 seen once, N in the table. */
function estimateDistinct(n: number, d: number, f1: number, total: number): number {
  if (n === 0 || d === 0) return 0;
  if (n >= total) return d;
  const est = (n * d) / (n - f1 + (f1 * n) / total);
  return Math.round(Math.min(Math.max(est, d), total));
}

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

/** Table names from text EXPLAIN ("XN Seq Scan on orders o"), qualified by the schema the statement names them with. */
export function referencedFromRedshiftPlan(planLines: string[], sql: string): { datasets: string[]; fields: string[] } {
  const datasets = new Set<string>();
  for (const line of planLines) {
    const m = /\bScan(?: using \S+)? on "?([\w$]+)"?(?:\."?([\w$]+)"?)?/.exec(line) ?? /\bS3 (?:Seq |Query )?Scan "?([\w$]+)"?(?:\."?([\w$]+)"?)?/.exec(line);
    if (!m) continue;
    if (m[2]) {
      datasets.add(`${m[1]}.${m[2]}`);
      continue;
    }
    const name = m[1]!;
    const schema = new RegExp(`"?([\\w$]+)"?\\s*\\.\\s*"?${name.replace(/\$/g, '\\$')}"?\\b`, 'i').exec(sql)?.[1];
    datasets.add(schema ? `${schema}.${name}` : name);
  }
  // Plain EXPLAIN names no output columns; fields stay empty rather than guessed.
  return { datasets: [...datasets].sort(), fields: [] };
}

interface TableRow {
  table_name: string;
  table_type: string;
  remarks: string | null;
}
interface ColumnRow {
  table_name: string;
  column_name: string;
  ordinal_position: number | string;
  is_nullable: string | null;
  data_type: string;
  character_maximum_length: number | string | null;
  numeric_precision: number | string | null;
  numeric_scale: number | string | null;
  remarks: string | null;
}
interface ConstraintRow {
  table_name: string;
  conname: string;
  contype: string;
  pos: number;
  col: string;
  ref_schema: string | null;
  ref_table: string | null;
  ref_col: string | null;
}

export class RedshiftConnector implements Connector {
  readonly kind = 'redshift' as const;
  readonly dialect = 'redshift' as const;
  private readonly pool: pg.Pool;
  private readonly timeoutMs: number;
  private currentDb: string | null = null;
  /** Whether the SVV_ALL_* views exist; older provisioned clusters only have SVV_TABLES/SVV_COLUMNS. */
  private allViews: boolean | null = null;

  constructor(config: RedshiftConfig) {
    const { statementTimeoutMs, ...limits } = pgTimeouts(config);
    this.pool = new pg.Pool({ ...redshiftSslOptions(config.connectionString), max: 2, application_name: 'metadata-collector', ...limits });
    this.timeoutMs = statementTimeoutMs;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async query<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
    const client = await this.pool.connect();
    let failed: Error | undefined;
    try {
      await client.query(`SET statement_timeout TO ${Math.floor(this.timeoutMs)}`);
      return (await client.query<T>({ text, values })).rows;
    } catch (err) {
      failed = err as Error;
      throw err;
    } finally {
      // A connection that failed mid-call is dropped, never handed out again.
      client.release(failed);
    }
  }

  private async works(sql: string): Promise<boolean> {
    return this.query(sql).then(
      () => true,
      () => false,
    );
  }

  private async database(): Promise<string> {
    if (this.currentDb === null) {
      const [row] = await this.query<{ db: string }>('SELECT current_database() AS db');
      this.currentDb = row?.db ?? '';
    }
    return this.currentDb;
  }

  private async hasAllViews(): Promise<boolean> {
    if (this.allViews === null) this.allViews = await this.works('SELECT 1 FROM svv_all_tables LIMIT 1');
    return this.allViews;
  }

  /** Two-part name in the connected database, three-part (cross-database, RA3) elsewhere. */
  private async ref(dataset: DatasetRef): Promise<string> {
    const [db, schema] = dataset.namespace;
    const local = db === (await this.database());
    return [...(local ? [] : [db!]), schema!, dataset.name].map(quoteIdent).join('.');
  }

  async test(): Promise<TestReport> {
    try {
      await this.database();
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: pgSourceErrorClass(err) };
    }
    const missing: string[] = [];
    const catalog = (await this.hasAllViews()) || (await this.works('SELECT 1 FROM svv_tables LIMIT 1'));
    if (!catalog) missing.push('USAGE on the schemas to collect (catalog views return nothing)');
    if (!(await this.works('SELECT 1 FROM svv_table_info LIMIT 1'))) missing.push('access to SVV_TABLE_INFO (row estimates)');
    const sysHistory = await this.works('SELECT 1 FROM sys_query_history LIMIT 1');
    const usage = sysHistory || (await this.works('SELECT 1 FROM stl_query LIMIT 1'));
    if (!usage) missing.push('SYSLOG ACCESS UNRESTRICTED or the sys:monitor role (usage from SYS_QUERY_HISTORY / STL_QUERY)');
    else {
      // Without unrestricted access these views show only the caller's own queries, which usage skips.
      const others = await this.query(
        `SELECT 1 FROM ${sysHistory ? 'sys_query_history WHERE user_id' : 'stl_query WHERE userid'} <> (SELECT usesysid FROM pg_user WHERE usename = current_user) LIMIT 1`,
      ).catch(() => []);
      if (others.length === 0) missing.push('SYSLOG ACCESS UNRESTRICTED or the sys:monitor role (only the collector\'s own queries are visible)');
    }
    const [sel] = await this.query<{ ok: number | string }>(
      `SELECT max(CASE WHEN has_table_privilege(quote_ident(schemaname) || '.' || quote_ident(tablename), 'select') THEN 1 ELSE 0 END) AS ok
       FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND schemaname NOT LIKE 'pg\\_%'`,
    ).catch(() => [{ ok: 0 }]);
    const scan = Number(sel?.ok ?? 0) === 1;
    if (!scan) missing.push('SELECT on included tables (scan mode, join evidence)');
    return { connected: true, features: { catalog, scan, usage, explain: true }, missingGrants: missing };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const lines = [
      '-- User for the metadata collector. Catalog mode reads system views only.',
      'CREATE USER metadata_collector PASSWORD :password;',
      'GRANT USAGE ON SCHEMA :schema TO metadata_collector;',
      '-- Spectrum: also GRANT USAGE ON SCHEMA :external_schema. Datashares: GRANT USAGE ON DATABASE :shared_database.',
      '-- Row estimates and other users\' query history (SVV_TABLE_INFO, STL_QUERY). Provisioned clusters:',
      'ALTER USER metadata_collector SYSLOG ACCESS UNRESTRICTED;',
      '-- Serverless, or any cluster that uses roles for the SYS_* views:',
      'GRANT ROLE "sys:monitor" TO metadata_collector;',
    ];
    if (mode === 'scan') lines.push('GRANT SELECT ON ALL TABLES IN SCHEMA :schema TO metadata_collector;');
    return lines.join('\n');
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const db = await this.database();
    const all = await this.hasAllViews();
    const schemas = all
      ? await this.query<{ database_name: string; schema_name: string }>(
          'SELECT DISTINCT trim(database_name) AS database_name, trim(schema_name) AS schema_name FROM svv_all_schemas ORDER BY 1, 2',
        )
      : (await this.query<{ schema_name: string }>('SELECT nspname AS schema_name FROM pg_namespace ORDER BY 1')).map((s) => ({ database_name: db, schema_name: s.schema_name }));
    const comments = await this.query<{ schema_name: string; description: string }>(
      `SELECT n.nspname AS schema_name, d.description FROM pg_namespace n
       JOIN pg_description d ON d.objoid = n.oid AND d.objsubid = 0
       JOIN pg_class k ON k.oid = d.classoid AND k.relname = 'pg_namespace'`,
    ).catch(() => []);
    const commentOf = new Map(comments.map((c) => [c.schema_name, c.description]));
    const included = schemas.filter((s) => !SYSTEM_SCHEMAS.has(s.schema_name) && !s.schema_name.startsWith('pg_') && selected([s.database_name, s.schema_name], options));

    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    for (const s of included) {
      try {
        datasets.push(...(await this.extractSchema(s.database_name, s.schema_name, s.database_name === db, all, options)));
      } catch {
        failedNamespaces.push([s.database_name, s.schema_name]);
      }
    }
    return {
      namespaces: included.map((s) => ({ path: [s.database_name, s.schema_name], comment: s.database_name === db ? (commentOf.get(s.schema_name) ?? null) : null })),
      datasets,
      lineage: [],
      usage: await this.usage(db).catch(() => []),
      artifacts: [],
      failedNamespaces,
    };
  }

  private async extractSchema(db: string, schema: string, local: boolean, all: boolean, options: ExtractOptions): Promise<RawDataset[]> {
    const tables = all
      ? await this.query<TableRow>(
          'SELECT table_name, table_type, remarks FROM svv_all_tables WHERE database_name = $1 AND schema_name = $2 ORDER BY table_name',
          [db, schema],
        )
      : await this.query<TableRow>(
          'SELECT table_name, table_type, NULL AS remarks FROM svv_tables WHERE table_catalog = $1 AND table_schema = $2 ORDER BY table_name',
          [db, schema],
        );
    if (tables.length === 0) return [];
    const columns = all
      ? await this.query<ColumnRow>(
          `SELECT table_name, column_name, ordinal_position, is_nullable, data_type, character_maximum_length, numeric_precision, numeric_scale, remarks
           FROM svv_all_columns WHERE database_name = $1 AND schema_name = $2 ORDER BY table_name, ordinal_position`,
          [db, schema],
        )
      : await this.query<ColumnRow>(
          `SELECT table_name, column_name, ordinal_position, is_nullable, data_type, character_maximum_length, numeric_precision, numeric_scale, remarks
           FROM svv_columns WHERE table_catalog = $1 AND table_schema = $2 ORDER BY table_name, ordinal_position`,
          [db, schema],
        );

    // Keys, comments, row estimates and materialized views live in the connected database's catalog only.
    const constraints = local ? await this.constraints(schema) : [];
    const descriptions = local
      ? await this.query<{ table_name: string; objsubid: number; column_name: string | null; description: string }>(
          `SELECT c.relname AS table_name, d.objsubid, a.attname AS column_name, d.description
           FROM pg_description d
           JOIN pg_class k ON k.oid = d.classoid AND k.relname = 'pg_class'
           JOIN pg_class c ON c.oid = d.objoid JOIN pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.objsubid AND d.objsubid > 0
           WHERE n.nspname = $1`,
          [schema],
        )
      : [];
    const info = local
      ? await this.query<{ table: string; tbl_rows: string | number | null; estimated_visible_rows: string | number | null }>(
          'SELECT "table", tbl_rows, estimated_visible_rows FROM svv_table_info WHERE "schema" = $1',
          [schema],
        ).catch(() => [])
      : [];
    const mvs = local
      ? new Set(
          (await this.query<{ name: string }>('SELECT name FROM svv_mv_info WHERE database_name = $1 AND schema_name = $2', [db, schema]).catch(() => [])).map((m) => m.name.trim()),
        )
      : new Set<string>();

    const tableComment = new Map(descriptions.filter((d) => d.objsubid === 0).map((d) => [d.table_name, d.description]));
    const columnComment = new Map(descriptions.filter((d) => d.objsubid > 0 && d.column_name).map((d) => [`${d.table_name}\u0000${d.column_name}`, d.description]));
    const infoByTable = new Map(info.map((i) => [i.table.trim(), i]));

    const out: RawDataset[] = [];
    for (const t of tables) {
      const type = t.table_type.trim().toUpperCase();
      const kind: RawDataset['kind'] = mvs.has(t.table_name) ? 'materialized_view' : type === 'VIEW' ? 'view' : type === 'EXTERNAL TABLE' ? 'external' : 'table';
      const cons = constraints.filter((c) => c.table_name === t.table_name);
      const byName = new Map<string, ConstraintRow[]>();
      for (const c of cons) byName.set(c.conname, [...(byName.get(c.conname) ?? []), c]);
      const groups = [...byName.values()].map((g) => g.sort((a, b) => a.pos - b.pos));
      // Estimated visible rows leave out deleted rows that VACUUM has not reclaimed yet. Empty
      // tables are absent from SVV_TABLE_INFO; absence is not proof of zero, so the count stays unknown.
      const ti = infoByTable.get(t.table_name);
      const est = ti ? (ti.estimated_visible_rows ?? ti.tbl_rows) : null;
      const ds: RawDataset = {
        namespace: [db, schema],
        name: t.table_name,
        kind,
        rowCount: est === null ? null : Number(est),
        rowCountQuality: est === null ? null : 'estimated',
        comment: t.remarks ?? tableComment.get(t.table_name) ?? null,
        freshnessAt: null,
        keys: {
          // Redshift does not enforce these; they are what the owner declared.
          primary: groups.find((g) => g[0]!.contype === 'p')?.map((c) => c.col) ?? [],
          unique: groups.filter((g) => g[0]!.contype === 'u').map((g) => g.map((c) => c.col)),
          foreign: groups
            .filter((g) => g[0]!.contype === 'f' && g[0]!.ref_table)
            .map((g) => ({ fields: g.map((c) => c.col), refNamespace: [db, g[0]!.ref_schema!], ref: g[0]!.ref_table!, refFields: g.map((c) => c.ref_col ?? '') })),
        },
        fields: columns
          .filter((c) => c.table_name === t.table_name)
          .map((c) => {
            const nativeType = nativeTypeOf(c);
            const field: RawField = {
              name: c.column_name,
              ordinal: Number(c.ordinal_position),
              nativeType,
              logicalType: redshiftLogicalType(nativeType),
              nullable: (c.is_nullable ?? 'YES').trim().toUpperCase() !== 'NO',
              comment: c.remarks ?? columnComment.get(`${t.table_name}\u0000${c.column_name}`) ?? null,
            };
            return field;
          }),
      };
      // Scan covers local tables only: Spectrum bills per byte scanned and a sample cannot prune
      // files; datashare and other databases need cross-database reads, which not every node type has.
      if (options.profile === 'scan' && options.scanAllowed && local && kind === 'table') await this.scanDataset(ds);
      out.push(ds);
    }
    return out;
  }

  /** Declared keys with columns in key order; conkey[i] pairs with confkey[i]. */
  private async constraints(schema: string): Promise<ConstraintRow[]> {
    const rows = await this.query<ConstraintRow>(
      `SELECT t.relname AS table_name, c.conname, c.contype, g.i AS pos, a.attname AS col,
              rn.nspname AS ref_schema, rt.relname AS ref_table, ra.attname AS ref_col
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       CROSS JOIN (SELECT generate_series(1, 32) AS i) g
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[g.i]
       LEFT JOIN pg_class rt ON rt.oid = c.confrelid LEFT JOIN pg_namespace rn ON rn.oid = rt.relnamespace
       LEFT JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = c.confkey[g.i]
       WHERE n.nspname = $1 AND c.contype IN ('p', 'u', 'f')
       ORDER BY t.relname, c.conname, g.i`,
      [schema],
    );
    return rows.map((r) => ({ ...r, pos: Number(r.pos) }));
  }

  /** Scan mode: exact row count, then column statistics over a random sample of SAMPLE_ROWS rows. */
  private async scanDataset(ds: RawDataset): Promise<void> {
    const table = await this.ref(ds);
    const [{ n } = { n: 0 }] = await this.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
    const rows = Number(n);
    ds.rowCount = rows;
    ds.rowCountQuality = 'exact';
    if (ds.fields.length === 0) return;
    const sampled = rows > SAMPLE_ROWS;
    const sampleRows = Math.min(rows, SAMPLE_ROWS);
    const plan = ds.fields.map((f, i) => ({ f, alias: `c${i}`, col: quoteIdent(f.name), shape: shapeOf(f.logicalType) }));
    // Only lengths, flags and ordered values enter the sample; strings and opaque values stay in the warehouse.
    const projections = plan.map((p) => {
      if (p.shape === 'string') return `octet_length(${p.col}) AS ${p.alias}`;
      if (p.shape === 'opaque') return `CASE WHEN ${p.col} IS NULL THEN NULL ELSE 1 END AS ${p.alias}`;
      // Ordered values stay typed here so min/max compare as numbers and times, not text.
      return `${p.shape === 'ordered' ? p.col : valueExpr(p.col, p.shape)} AS ${p.alias}`;
    });
    const aggregates = plan.map((p) => {
      const parts = [`count(${p.alias}) AS ${p.alias}_nn`];
      if (p.shape === 'string') parts.push(`avg(${p.alias}::float8) AS ${p.alias}_len`);
      if (p.shape === 'ordered') parts.push(`avg(octet_length(${p.alias}::varchar)::float8) AS ${p.alias}_len`, `min(${p.alias})::varchar AS ${p.alias}_min`, `max(${p.alias})::varchar AS ${p.alias}_max`);
      return parts.join(', ');
    });
    const [agg] = await this.query<Record<string, string | number | null>>(
      `SELECT ${aggregates.join(', ')} FROM (SELECT ${projections.join(', ')} FROM ${table} ORDER BY RANDOM() LIMIT ${SAMPLE_ROWS}) s`,
    );
    for (const p of plan) {
      const f = p.f;
      const nonNull = Number(agg?.[`${p.alias}_nn`] ?? 0);
      const len = agg?.[`${p.alias}_len`];
      f.rowCount = rows;
      f.stats = { nullFraction: sampleRows ? 1 - nonNull / sampleRows : 0, distinctCount: null, avgLength: len === null || len === undefined ? null : Number(len), quality: sampled ? 'sampled' : 'exact' };
      const min = agg?.[`${p.alias}_min`];
      const max = agg?.[`${p.alias}_max`];
      // Sample min/max: the full range would cost a second full read of every column.
      if (p.shape === 'ordered' && min !== null && min !== undefined && max !== null && max !== undefined) {
        f.range = { min: toIso(coerce(String(min), f.logicalType), f.logicalType), max: toIso(coerce(String(max), f.logicalType), f.logicalType) };
      }
      if (p.shape === 'opaque') continue;
      // Distinct count and top values in one pass; values leave the warehouse only when there are at most 50.
      const groups = await this.query<{ v: string | null; c: string; d: string; f1: string; nn: string }>(
        `SELECT CASE WHEN d <= ${TOP_K - 1} THEN v END AS v, c, d, f1, nn FROM (
           SELECT v, c, count(*) OVER () AS d, sum(CASE WHEN c = 1 THEN 1 ELSE 0 END) OVER () AS f1, sum(c) OVER () AS nn
           FROM (SELECT v, count(*) AS c FROM (SELECT ${valueExpr(p.col, p.shape)} AS v FROM ${table} ORDER BY RANDOM() LIMIT ${SAMPLE_ROWS}) s
                 WHERE v IS NOT NULL GROUP BY v) g
         ) w ORDER BY 2 DESC, 1 LIMIT ${TOP_K}`,
      );
      const first = groups[0];
      const d = Number(first?.d ?? 0);
      const population = Math.round(rows * (1 - (f.stats.nullFraction ?? 0)));
      f.stats.distinctCount = sampled ? estimateDistinct(Number(first?.nn ?? 0), d, Number(first?.f1 ?? 0), population) : d;
      if (d > 0 && d <= TOP_K - 1) {
        // Counts scaled from the sample to the table, as the catalog path of other connectors reports them.
        const scale = sampleRows ? rows / sampleRows : 1;
        f.topValues = groups.filter((g) => g.v !== null).map((g) => ({ v: coerce(g.v!, f.logicalType), n: Math.round(Number(g.c) * scale) }));
      }
    }
  }

  private async usage(db: string): Promise<RawUsage[]> {
    const since = new Date(Date.now() - USAGE_DAYS * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    const self = '(SELECT usesysid FROM pg_user WHERE usename = current_user)';
    // The collector's own queries (scans, probes) are not usage.
    const rows = await this.query<{ text: string; calls: string }>(
      `SELECT query_text AS text, count(*) AS calls FROM sys_query_history
       WHERE database_name = $1 AND query_type = 'SELECT' AND lower(status) = 'success' AND start_time >= $2 AND user_id <> ${self}
       GROUP BY query_text`,
      [db, since],
    ).catch(() =>
      // Provisioned clusters without SYS_* views. STL keeps about a week, so counts cover less than 30 days.
      // SVL_QLOG holds only the first 60 characters, too little to find joins.
      this.query<{ text: string; calls: string }>(
        `SELECT querytxt AS text, count(*) AS calls FROM stl_query
         WHERE trim(database) = $1 AND aborted = 0 AND starttime >= $2 AND userid <> ${self}
           AND (ltrim(querytxt) ILIKE 'select%' OR ltrim(querytxt) ILIKE 'with%')
         GROUP BY querytxt`,
        [db, since],
      ),
    );
    // Query texts carry literals (no normalisation as in pg_stat_statements): scrub before parsing.
    const usage = usageFromQueries(
      db,
      rows.map((r) => ({ text: scrubLiterals(r.text.replace(/\\n/g, ' ').trim()), calls: Number(r.calls) })),
    );
    for (const u of usage) for (const a of u.aggregates) a.filterFields = a.filterFields.filter((f) => !/^\d/.test(f));
    return usage;
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const l = await this.ref(input.left.dataset);
    const r = await this.ref(input.right.dataset);
    const lk = input.left.fields.map(quoteIdent);
    const rk = input.right.fields.map(quoteIdent);
    // No ROW() in Redshift: composite keys join their text forms with a unit separator.
    const tuple = (cols: string[], alias: string) => cols.map((c) => `${alias}.${c}::varchar(65535)`).join(` || chr(31) || `);
    const notNull = (cols: string[], alias: string) => cols.map((c) => `${alias}.${c} IS NOT NULL`).join(' AND ');
    const seed = Math.trunc(input.seed);
    const size = Math.max(0, Math.trunc(input.sampleSize));
    const [res] = await this.query<{ total: string; matched: string; r_distinct: string; r_rows: string; l_distinct: string }>(
      `WITH l AS (
         SELECT DISTINCT ${tuple(lk, 'a')} AS k FROM ${l} a WHERE ${notNull(lk, 'a')}
       ), ls AS (
         SELECT k FROM l ORDER BY md5(k || '${seed}') LIMIT ${size}
       ), rv AS (
         SELECT ${tuple(rk, 'b')} AS k FROM ${r} b WHERE ${notNull(rk, 'b')}
       )
       SELECT (SELECT count(*) FROM ls) AS total,
              (SELECT count(*) FROM ls WHERE ls.k IN (SELECT k FROM rv)) AS matched,
              (SELECT count(DISTINCT k) FROM rv) AS r_distinct,
              (SELECT count(*) FROM rv) AS r_rows,
              (SELECT count(*) FROM l) AS l_distinct`,
    );
    const total = Number(res?.total ?? 0);
    const matched = Number(res?.matched ?? 0);
    const rRows = Number(res?.r_rows ?? 0);
    return {
      containment: total ? matched / total : 0,
      sampleSize: total,
      matched,
      targetUniqueness: rRows ? Number(res?.r_distinct ?? 0) / rRows : 0,
      quality: Number(res?.l_distinct ?? 0) <= input.sampleSize ? 'exact' : 'sampled',
    };
  }

  async validateSql(sql: string, timeoutMs: number): Promise<SqlValidation> {
    let client: pg.PoolClient | undefined;
    let failed: Error | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout TO ${Math.min(Math.floor(timeoutMs), 60_000)}`);
      // The extended protocol accepts exactly one statement (pg sends an empty values list over the
      // simple one, hence queryMode); EXPLAIN never executes it. Redshift's EXPLAIN has no FORMAT JSON.
      const explain = { text: `EXPLAIN ${sql.replace(/;\s*$/, '')}`, values: [], queryMode: 'extended' as const };
      const res = await client.query<{ 'QUERY PLAN': string }>(explain);
      return { status: 'pass', referenced: referencedFromRedshiftPlan(res.rows.map((r) => r['QUERY PLAN']), sql) };
    } catch (err) {
      failed = err as Error;
      return { status: 'fail', errorClass: errorClassOf(err), message: scrubLiterals(err instanceof Error ? err.message : String(err)), referenced: { datasets: [], fields: [] } };
    } finally {
      if (client) {
        await client.query('ROLLBACK').catch((err: Error) => (failed ??= err));
        client.release(failed);
      }
    }
  }
}
