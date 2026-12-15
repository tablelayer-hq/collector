import pg from 'pg';
import { scrubLiterals, type RawField } from '@ctx/policy';
import {
  CLIENT_TIMEOUT_GRACE_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  logicalTypeOf,
  type Connector,
  type SourceTimeouts,
  type ExtractOptions,
  type JoinEvidence,
  type JoinEvidenceInput,
  type RawDataset,
  type RawSource,
  type RawUsage,
  type SqlValidation,
  type TestReport,
} from './types.ts';

// Postgres connector. Catalog mode reads pg_class/pg_stats only;
// scan mode runs aggregate queries and needs SELECT. Values read here stay in
// memory and reach the payload only through the redactor.

export interface PostgresConfig extends SourceTimeouts {
  connectionString: string;
  database?: string;
}

/**
 * Pool limits shared by the Postgres and Redshift connectors: the connect timeout covers
 * the login, and a client-side query timeout backs the server's statement_timeout, so a
 * server that stops answering fails the call instead of holding it.
 */
export function pgTimeouts(config: SourceTimeouts): { connectionTimeoutMillis: number; query_timeout: number; statementTimeoutMs: number } {
  const statementTimeoutMs = config.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  return { connectionTimeoutMillis: config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, query_timeout: statementTimeoutMs + CLIENT_TIMEOUT_GRACE_MS, statementTimeoutMs };
}

const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast'];
const TOP_K = 51; // one more than the payload limit, so "more than 50" is detectable

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;
const qualified = (schema: string, table: string) => `${quoteIdent(schema)}.${quoteIdent(table)}`;

function parsePgArrayText(text: string | null): string[] | null {
  if (text === null) return null;
  // Text form of a one-dimensional array: {a,"b c",NULL}
  const inner = text.slice(1, -1);
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let wasQuoted = false;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quoted) {
      if (c === '\\') cur += inner[++i] ?? '';
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') {
      quoted = true;
      wasQuoted = true;
    } else if (c === ',') {
      out.push(!wasQuoted && cur === 'NULL' ? '\u0000NULL' : cur);
      cur = '';
      wasQuoted = false;
    } else cur += c;
  }
  if (inner.length > 0) out.push(!wasQuoted && cur === 'NULL' ? '\u0000NULL' : cur);
  return out.filter((v) => v !== '\u0000NULL');
}

function coerce(value: string, logical: string): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === 't' || value === 'true';
  return value;
}

function toIso(value: string | number, logical: string): string | number {
  if ((logical === 'timestamp' || logical === 'date') && typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return logical === 'date' ? d.toISOString().slice(0, 10) : d.toISOString();
  }
  return value;
}

export class PostgresConnector implements Connector {
  readonly kind = 'postgres' as const;
  readonly dialect = 'postgres' as const;
  private readonly pool: pg.Pool;
  private readonly timeoutMs: number;

  constructor(config: PostgresConfig) {
    const { statementTimeoutMs, ...limits } = pgTimeouts(config);
    this.pool = new pg.Pool({ connectionString: config.connectionString, max: 2, application_name: 'metadata-collector', ...limits });
    this.timeoutMs = statementTimeoutMs;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async query<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
    const client = await this.pool.connect();
    let failed: Error | undefined;
    try {
      await client.query(`SET statement_timeout = ${Math.floor(this.timeoutMs)}`);
      return (await client.query<T>({ text, values })).rows;
    } catch (err) {
      failed = err as Error;
      throw err;
    } finally {
      // A connection that failed mid-call is dropped, never handed out again.
      client.release(failed);
    }
  }

  async test(): Promise<TestReport> {
    try {
      const [priv] = await this.query<{ stats: boolean; select_any: boolean; pgss: boolean }>(
        `SELECT has_table_privilege('pg_catalog.pg_statistic', 'SELECT') OR pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER') AS stats,
                EXISTS (SELECT 1 FROM information_schema.table_privileges WHERE grantee = current_user AND privilege_type = 'SELECT'
                        AND table_schema NOT IN ('pg_catalog','information_schema')) OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS select_any,
                EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS pgss`,
      );
      const missing: string[] = [];
      if (!priv?.select_any) missing.push('SELECT on included tables (scan mode, join evidence)');
      if (!priv?.pgss) missing.push('pg_stat_statements extension (usage)');
      return { connected: true, features: { catalog: true, scan: !!priv?.select_any, usage: !!priv?.pgss, explain: true }, missingGrants: missing };
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: pgSourceErrorClass(err) };
    }
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const lines = [
      '-- Role for the metadata collector. Catalog mode reads statistics only.',
      'CREATE ROLE metadata_collector LOGIN PASSWORD :password;',
      'GRANT CONNECT ON DATABASE :database TO metadata_collector;',
      'GRANT USAGE ON SCHEMA :schema TO metadata_collector;',
      'GRANT pg_read_all_stats TO metadata_collector;',
    ];
    if (mode === 'scan') lines.push('GRANT SELECT ON ALL TABLES IN SCHEMA :schema TO metadata_collector;');
    return lines.join('\n');
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const [{ db } = { db: '' }] = await this.query<{ db: string }>('SELECT current_database() AS db');
    const schemas = await this.query<{ nspname: string; comment: string | null }>(
      `SELECT n.nspname, obj_description(n.oid, 'pg_namespace') AS comment FROM pg_namespace n
       WHERE n.nspname <> ALL($1) AND n.nspname NOT LIKE 'pg\\_%' ORDER BY n.nspname`,
      [SYSTEM_SCHEMAS],
    );
    const included = schemas.filter((s) => selected([db, s.nspname], options));
    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    for (const schema of included) {
      try {
        datasets.push(...(await this.extractSchema(db, schema.nspname, options)));
      } catch {
        failedNamespaces.push([db, schema.nspname]);
      }
    }
    return {
      namespaces: included.map((s) => ({ path: [db, s.nspname], comment: s.comment })),
      datasets,
      lineage: [],
      usage: await this.usage(db).catch(() => []),
      artifacts: [],
      grants: await this.grants(db, datasets).catch(() => []),
      failedNamespaces,
    };
  }

  /**
   * Roles granted SELECT on the extracted tables, directly or through role
   * membership; names only. The connecting role and superusers are left out.
   */
  private async grants(db: string, datasets: RawDataset[]): Promise<Array<{ role: string; dataset: { namespace: string[]; name: string } }>> {
    if (!datasets.length) return [];
    const rows = await this.query<{ role: string; schema: string; table: string }>(
      `WITH RECURSIVE members(role, granted) AS (
         SELECT r.rolname, r.rolname FROM pg_roles r WHERE NOT r.rolsuper AND r.rolname NOT LIKE 'pg\\_%' AND r.rolname <> current_user
         UNION
         SELECT m.role, g.rolname FROM members m JOIN pg_auth_members am ON am.member = (SELECT oid FROM pg_roles WHERE rolname = m.granted) JOIN pg_roles g ON g.oid = am.roleid
       )
       SELECT DISTINCT m.role, t.table_schema AS schema, t.table_name AS table
         FROM information_schema.role_table_grants t JOIN members m ON m.granted = t.grantee
        WHERE t.privilege_type = 'SELECT' AND t.table_schema = ANY($1)`,
      [[...new Set(datasets.map((d) => d.namespace[1]!))]],
    );
    const known = new Set(datasets.map((d) => `${d.namespace[1]}.${d.name}`));
    return rows.filter((r) => known.has(`${r.schema}.${r.table}`)).map((r) => ({ role: r.role, dataset: { namespace: [db, r.schema], name: r.table } }));
  }

  private async extractSchema(db: string, schema: string, options: ExtractOptions): Promise<RawDataset[]> {
    const tables = await this.query<{ oid: number; relname: string; relkind: string; reltuples: number; comment: string | null }>(
      `SELECT c.oid::int AS oid, c.relname, c.relkind, c.reltuples::float8 AS reltuples, obj_description(c.oid, 'pg_class') AS comment
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r','v','m','p','f') ORDER BY c.relname`,
      [schema],
    );
    if (tables.length === 0) return [];
    const oids = tables.map((t) => t.oid);
    const columns = await this.query<{ attrelid: number; attname: string; attnum: number; type: string; nullable: boolean; comment: string | null }>(
      `SELECT a.attrelid::int AS attrelid, a.attname, a.attnum::int AS attnum, format_type(a.atttypid, a.atttypmod) AS type,
              NOT a.attnotnull AS nullable, col_description(a.attrelid, a.attnum) AS comment
       FROM pg_attribute a WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`,
      [oids],
    );
    const constraints = await this.query<{ conrelid: number; contype: string; cols: string[]; ref_schema: string | null; ref_table: string | null; ref_cols: string[] | null }>(
      `SELECT c.conrelid::int AS conrelid, c.contype,
              ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.o) AS cols,
              rn.nspname AS ref_schema, rc.relname AS ref_table,
              CASE WHEN c.contype = 'f' THEN ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.o) END AS ref_cols
       FROM pg_constraint c LEFT JOIN pg_class rc ON rc.oid = c.confrelid LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       WHERE c.conrelid = ANY($1::oid[]) AND c.contype IN ('p','u','f') ORDER BY c.conrelid, c.conname`,
      [oids],
    );
    const stats = await this.query<{
      tablename: string;
      attname: string;
      null_frac: number;
      n_distinct: number;
      avg_width: number;
      mcv: string | null;
      mcf: number[] | null;
      hist: string | null;
    }>(
      `SELECT tablename, attname, null_frac::float8 AS null_frac, n_distinct::float8 AS n_distinct, avg_width,
              most_common_vals::text AS mcv, most_common_freqs::float8[] AS mcf, histogram_bounds::text AS hist
       FROM pg_stats WHERE schemaname = $1`,
      [schema],
    );
    const statsByCol = new Map(stats.map((s) => [`${s.tablename}\u0000${s.attname}`, s]));

    const out: RawDataset[] = [];
    for (const t of tables) {
      const cols = columns.filter((c) => c.attrelid === t.oid);
      const cons = constraints.filter((c) => c.conrelid === t.oid);
      const hasStats = t.reltuples >= 0 && cols.some((c) => statsByCol.has(`${t.relname}\u0000${c.attname}`));
      const useScan = (options.profile === 'scan' || !hasStats) && options.scanAllowed && t.relkind !== 'v';
      const kind = t.relkind === 'v' ? 'view' : t.relkind === 'm' ? 'materialized_view' : t.relkind === 'f' ? 'external' : 'table';
      const ds: RawDataset = {
        namespace: [db, schema],
        name: t.relname,
        kind,
        rowCount: hasStats ? Math.round(t.reltuples) : null,
        rowCountQuality: hasStats ? 'estimated' : null,
        comment: t.comment,
        freshnessAt: null,
        keys: {
          primary: cons.find((c) => c.contype === 'p')?.cols ?? [],
          unique: cons.filter((c) => c.contype === 'u').map((c) => c.cols),
          foreign: cons
            .filter((c) => c.contype === 'f' && c.ref_table)
            .map((c) => ({ fields: c.cols, refNamespace: [db, c.ref_schema!], ref: c.ref_table!, refFields: c.ref_cols ?? [] })),
        },
        fields: cols.map((c) => {
          const logicalType = logicalTypeOf(c.type);
          const field: RawField = { name: c.attname, ordinal: c.attnum, nativeType: c.type, logicalType, nullable: c.nullable, comment: c.comment };
          const s = statsByCol.get(`${t.relname}\u0000${c.attname}`);
          if (s && hasStats) {
            const rows = Math.max(t.reltuples, 0);
            const distinct = s.n_distinct < 0 ? Math.round(-s.n_distinct * rows) : Math.round(s.n_distinct);
            field.stats = { nullFraction: s.null_frac, distinctCount: distinct, avgLength: s.avg_width, quality: 'estimated' };
            const mcv = parsePgArrayText(s.mcv);
            if (mcv && s.mcf) {
              field.topValues = mcv.map((v, i) => ({ v: coerce(v, logicalType), n: Math.round((s.mcf![i] ?? 0) * rows) }));
            }
            const hist = parsePgArrayText(s.hist);
            if (hist && hist.length >= 2) {
              field.range = { min: toIso(coerce(hist[0]!, logicalType) as string | number, logicalType), max: toIso(coerce(hist[hist.length - 1]!, logicalType) as string | number, logicalType) };
            }
          }
          return field;
        }),
      };
      if (useScan) await this.scanDataset(ds);
      out.push(ds);
    }
    return out;
  }

  /** Scan mode: exact aggregates over the table (the fixture is small; large tables would use TABLESAMPLE). */
  private async scanDataset(ds: RawDataset): Promise<void> {
    const table = qualified(ds.namespace[1]!, ds.name);
    const [{ n } = { n: 0 }] = await this.query<{ n: string }>(`SELECT count(*)::bigint AS n FROM ${table}`);
    const rows = Number(n);
    ds.rowCount = rows;
    ds.rowCountQuality = 'exact';
    for (const f of ds.fields) {
      const col = quoteIdent(f.name);
      const comparable = f.logicalType !== 'json' && f.logicalType !== 'binary' && f.logicalType !== 'array';
      const [agg] = await this.query<{ nulls: string; distinct: string | null; avg_len: number | null; min: string | null; max: string | null }>(
        `SELECT count(*) FILTER (WHERE ${col} IS NULL)::bigint AS nulls,
                ${comparable ? `count(DISTINCT ${col})::bigint` : 'NULL'} AS distinct,
                avg(octet_length(${col}::text))::float8 AS avg_len,
                ${comparable ? `min(${col})::text` : 'NULL'} AS min, ${comparable ? `max(${col})::text` : 'NULL'} AS max
         FROM ${table}`,
      );
      if (!agg) continue;
      const distinct = agg.distinct === null ? null : Number(agg.distinct);
      f.stats = { nullFraction: rows ? Number(agg.nulls) / rows : 0, distinctCount: distinct, avgLength: agg.avg_len, quality: 'exact' };
      f.rowCount = rows;
      if (agg.min !== null && agg.max !== null) {
        f.range = { min: toIso(coerce(agg.min, f.logicalType) as string | number, f.logicalType), max: toIso(coerce(agg.max, f.logicalType) as string | number, f.logicalType) };
      }
      if (comparable && distinct !== null && distinct <= TOP_K - 1) {
        const top = await this.query<{ v: string; n: string }>(
          `SELECT ${col}::text AS v, count(*)::bigint AS n FROM ${table} WHERE ${col} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_K}`,
        );
        f.topValues = top.map((r) => ({ v: coerce(r.v, f.logicalType), n: Number(r.n) }));
      }
    }
  }

  private async usage(db: string): Promise<RawUsage[]> {
    const [ext] = await this.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS ok`);
    if (!ext?.ok) return [];
    const rows = await this.query<{ query: string; calls: string }>(`SELECT query, calls::bigint AS calls FROM pg_stat_statements WHERE query ~* '^\\s*(select|with)'`);
    return usageFromQueries(db, rows.map((r) => ({ text: r.query, calls: Number(r.calls) })));
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const l = qualified(input.left.dataset.namespace[1]!, input.left.dataset.name);
    const r = qualified(input.right.dataset.namespace[1]!, input.right.dataset.name);
    const lk = input.left.fields.map(quoteIdent);
    const rk = input.right.fields.map(quoteIdent);
    const tuple = (cols: string[], alias: string) => (cols.length === 1 ? `${alias}.${cols[0]}::text` : `ROW(${cols.map((c) => `${alias}.${c}::text`).join(',')})::text`);
    const notNull = (cols: string[], alias: string) => cols.map((c) => `${alias}.${c} IS NOT NULL`).join(' AND ');
    const [res] = await this.query<{ total: string; matched: string; r_distinct: string; r_rows: string; l_distinct: string }>(
      `WITH l AS (
         SELECT DISTINCT ${tuple(lk, 'a')} AS k FROM ${l} a WHERE ${notNull(lk, 'a')}
       ), ls AS (
         SELECT k FROM l ORDER BY md5(k || $1::text) LIMIT $2
       ), rv AS (
         SELECT ${tuple(rk, 'b')} AS k FROM ${r} b WHERE ${notNull(rk, 'b')}
       )
       SELECT (SELECT count(*) FROM ls)::bigint AS total,
              (SELECT count(*) FROM ls WHERE ls.k IN (SELECT k FROM rv))::bigint AS matched,
              (SELECT count(DISTINCT k) FROM rv)::bigint AS r_distinct,
              (SELECT count(*) FROM rv)::bigint AS r_rows,
              (SELECT count(*) FROM l)::bigint AS l_distinct`,
      [String(input.seed), input.sampleSize],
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

  /**
   * Runs one read-only SELECT for a pipeline `query` step: a read-only transaction,
   * the source's statement timeout, the extended protocol (exactly one statement) and
   * a row cap one above `maxRows`, so the caller can tell the cap was reached.
   */
  async readQuery(sql: string, params: unknown[], options: { maxRows: number }): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
    const client = await this.pool.connect();
    let failed: Error | undefined;
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(this.timeoutMs)}`);
      const text = `SELECT * FROM (${sql.replace(/;\s*$/, '')}) AS pipeline_query LIMIT ${Math.floor(options.maxRows) + 1}`;
      // (queryMode is supported at runtime but missing from pg's types, hence the variable.)
      const query = { text, values: params, queryMode: 'extended' as const };
      const res = await client.query<Record<string, unknown>>(query);
      return { columns: res.fields.map((f) => f.name), rows: res.rows };
    } catch (err) {
      failed = err as Error;
      throw err;
    } finally {
      await client.query('ROLLBACK').catch((err: Error) => (failed ??= err));
      client.release(failed);
    }
  }

  async validateSql(sql: string, timeoutMs: number): Promise<SqlValidation> {
    let client: pg.PoolClient | undefined;
    let failed: Error | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Math.min(Math.floor(timeoutMs), 60_000)}`);
      // The extended protocol accepts exactly one statement (pg sends empty `values` over the
      // simple one unless queryMode says otherwise); EXPLAIN never executes it.
      // (queryMode is supported at runtime but missing from pg's types, hence the variable.)
      const explain = { text: `EXPLAIN (VERBOSE, FORMAT JSON) ${sql.replace(/;\s*$/, '')}`, values: [], queryMode: 'extended' as const };
      const res = await client.query<{ 'QUERY PLAN': unknown }>(explain);
      const plan = res.rows[0]?.['QUERY PLAN'];
      return { status: 'pass', referenced: referencedFromPlan(plan) };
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

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

export function errorClassOf(err: unknown): NonNullable<SqlValidation['errorClass']> {
  const code = (err as { code?: string } | null)?.code ?? '';
  if (code === '42601') return 'syntax';
  if (code === '42P01' || code === '42703' || code === '3F000' || code === '42883') return code === '42883' ? 'type' : 'unknown_object';
  if (code === '42501') return 'permission';
  if (code.startsWith('42804') || code === '22P02') return 'type';
  if (code === '57014') return 'timeout';
  if (code === '25006') return 'permission';
  // Client-side limits (connect timeout, query read timeout) carry no SQLSTATE.
  if (!code && /time(d)? ?out|timeout/i.test((err as Error | null)?.message ?? '')) return 'timeout';
  return 'other';
}

/**
 * Why a Postgres or Redshift connection failed: `auth` for a refused login (28P01 wrong
 * password, 28000 no such role or no pg_hba entry), `network` when the host cannot be
 * reached, otherwise the statement error class.
 */
export function pgSourceErrorClass(err: unknown): string {
  const code = (err as { code?: string } | null)?.code ?? '';
  if (code === '28P01' || code === '28000') return 'auth';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(code)) return 'network';
  return errorClassOf(err);
}

function referencedFromPlan(plan: unknown): { datasets: string[]; fields: string[] } {
  const datasets = new Set<string>();
  const fields = new Set<string>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (typeof n['Relation Name'] === 'string') datasets.add(`${String(n['Schema'] ?? '')}.${n['Relation Name']}`);
    if (Array.isArray(n['Output'])) for (const o of n['Output']) if (typeof o === 'string' && /^\w+\.\w+$/.test(o)) fields.add(o);
    for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v);
  };
  walk(plan);
  return { datasets: [...datasets].sort(), fields: [...fields].sort() };
}

/**
 * Best-effort usage from normalised query texts (pg_stat_statements replaces
 * constants with $n, so no literals are read). Only names and counts are kept.
 */
export function usageFromQueries(db: string, queries: Array<{ text: string; calls: number }>): RawUsage[] {
  const byTable = new Map<string, RawUsage>();
  const get = (schema: string, name: string) => {
    const key = `${schema}.${name}`;
    let u = byTable.get(key);
    if (!u) {
      u = { dataset: { namespace: [db, schema], name }, queries30d: 0, fieldsUsed: {}, joins: [], aggregates: [] };
      byTable.set(key, u);
    }
    return u;
  };
  for (const q of queries) {
    const aliases = new Map<string, [string, string]>();
    for (const m of q.text.matchAll(/\b(?:from|join)\s+(\w+)\.(\w+)(?:\s+(?:as\s+)?(\w+))?/gi)) {
      const [, schema, name, alias] = m as unknown as [string, string, string, string | undefined];
      aliases.set((alias && !/^(on|where|join|left|inner|group|order)$/i.test(alias) ? alias : name).toLowerCase(), [schema, name]);
      get(schema, name).queries30d += q.calls;
    }
    for (const m of q.text.matchAll(/\b(\w+)\.(\w+)\s*=\s*(\w+)\.(\w+)/g)) {
      const [, a1, c1, a2, c2] = m as unknown as [string, string, string, string, string];
      const t1 = aliases.get(a1.toLowerCase());
      const t2 = aliases.get(a2.toLowerCase());
      if (!t1 || !t2 || (t1[0] === t2[0] && t1[1] === t2[1])) continue;
      const u = get(t1[0], t1[1]);
      const existing = u.joins.find((j) => j.with.name === t2[1] && j.with.namespace[1] === t2[0] && j.on[0]?.[0] === c1 && j.on[0]?.[1] === c2);
      if (existing) existing.count += q.calls;
      else u.joins.push({ with: { namespace: [db, t2[0]], name: t2[1] }, on: [[c1, c2]], count: q.calls });
    }
    for (const m of q.text.matchAll(/\b(sum|avg|count|min|max)\s*\(\s*(?:distinct\s+)?(?:(\w+)\.)?(\w+)\s*\)/gi)) {
      const [, fn, alias, col] = m as unknown as [string, string, string | undefined, string];
      const t = alias ? aliases.get(alias.toLowerCase()) : aliases.size === 1 ? [...aliases.values()][0] : undefined;
      if (!t) continue;
      const where = /\bwhere\b([\s\S]*?)(\bgroup\b|\border\b|$)/i.exec(q.text)?.[1] ?? '';
      const filterFields = [...new Set([...where.matchAll(/(?:\w+\.)?(\w+)\s*(?:=|<>|!=|\bin\b|\bis\b)/gi)].map((x) => x[1]!))].filter((f) => !/^\$\d+$/.test(f)).sort();
      const u = get(t[0], t[1]);
      const agg = u.aggregates.find((a) => a.fn === fn.toLowerCase() && a.field === col && a.filterFields.join() === filterFields.join());
      if (agg) agg.count += q.calls;
      else u.aggregates.push({ fn: fn.toLowerCase(), field: col, filterFields, count: q.calls });
      u.fieldsUsed[col] = (u.fieldsUsed[col] ?? 0) + q.calls;
    }
  }
  return [...byTable.values()].sort((a, b) => (a.dataset.namespace.join('.') + a.dataset.name).localeCompare(b.dataset.namespace.join('.') + b.dataset.name));
}
