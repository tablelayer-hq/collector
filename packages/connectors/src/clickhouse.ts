import { scrubLiterals, type RawField } from '@ctx/policy';
import type { LogicalType } from '@ctx/protocol';
import { usageFromQueries } from './postgres.ts';
import { CLIENT_TIMEOUT_GRACE_MS, DEFAULT_STATEMENT_TIMEOUT_MS, type Connector, type ExtractOptions, type JoinEvidence, type JoinEvidenceInput, type RawDataset, type RawSource, type RawUsage, type SourceTimeouts, type SqlValidation, type TestReport } from './types.ts';

// ClickHouse connector over the HTTP interface (fetch, no driver; namespace
// [database]). Every request runs with readonly=1 and max_execution_time.
// Catalog metadata comes from system.tables and system.columns; ClickHouse
// keeps no column statistics there, so stats come from a bounded sample when
// the policy allows scanning. Values stay in memory and reach the payload
// only through the redactor.

export interface ClickHouseConfig extends SourceTimeouts {
  /** HTTP(S) interface, e.g. https://host:8443 */
  url: string;
  user: string;
  password: string;
  sampleRows?: number | undefined;
  fetch?: typeof fetch | undefined;
}

type Row = Record<string, unknown>;

export class ClickHouseError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

const TOP_K = 51;
const SYSTEM_DATABASES = new Set(['system', 'information_schema', 'INFORMATION_SCHEMA']);
const LOG_COMMENT = 'metadata-collector';
const ident = (s: string) => `\`${s.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
const qualified = (ns: string[], name: string) => [...ns, name].map(ident).join('.');
const lit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

/** Strips one wrapper such as Nullable(T) and returns T. */
function unwrap(type: string, wrapper: string): string | null {
  const m = new RegExp(`^${wrapper}\\((.*)\\)$`).exec(type.trim());
  return m ? m[1]!.trim() : null;
}

export function clickhouseType(type: string): { logicalType: LogicalType; nullable: boolean } {
  let t = type.trim();
  let nullable = false;
  for (;;) {
    const lc = unwrap(t, 'LowCardinality');
    if (lc !== null) {
      t = lc;
      continue;
    }
    const n = unwrap(t, 'Nullable');
    if (n !== null) {
      t = n;
      nullable = true;
      continue;
    }
    // SimpleAggregateFunction(fn, T) stores plain T values.
    const s = /^SimpleAggregateFunction\(\s*[^,]+,\s*(.*)\)$/.exec(t);
    if (s) {
      t = s[1]!.trim();
      continue;
    }
    break;
  }
  const logicalType: LogicalType = /^(U?Int(8|16|32|64|128|256))$/.test(t)
    ? 'integer'
    : /^(Float32|Float64|BFloat16|Decimal(32|64|128|256)?\b)/.test(t)
      ? 'number'
      : /^(Bool|Boolean)$/.test(t)
        ? 'boolean'
        : /^Date(32)?$/.test(t)
          ? 'date'
          : /^DateTime(64)?\b/.test(t)
            ? 'timestamp'
            : /^Time(64)?\b/.test(t)
              ? 'time'
              : /^UUID$/.test(t)
                ? 'uuid'
                : /^(String|FixedString\(\d+\)|Enum(8|16)?\(|IPv4$|IPv6$)/.test(t)
                  ? 'string'
                  : /^Array\(/.test(t)
                    ? 'array'
                    : /^(Tuple|Map|Nested|JSON|Object)\b/.test(t)
                      ? 'json'
                      : 'other';
  return { logicalType, nullable };
}

export function clickhouseErrorClass(err: unknown): NonNullable<SqlValidation['errorClass']> {
  const text = `${(err as { code?: string })?.code ?? ''} ${err instanceof Error ? err.message : String(err)}`;
  if (/SYNTAX_ERROR|\bCode: 62\b|Multi-statements/i.test(text)) return 'syntax';
  if (/UNKNOWN_TABLE|UNKNOWN_DATABASE|UNKNOWN_IDENTIFIER|UNKNOWN_FUNCTION|NO_SUCH_COLUMN|THERE_IS_NO_COLUMN|UNKNOWN_COLUMN/i.test(text)) return 'unknown_object';
  if (/ACCESS_DENIED|AUTHENTICATION_FAILED|READONLY|NOT_ENOUGH_PRIVILEGES|UNKNOWN_USER|REQUIRED_PASSWORD|HTTP_40[13]/i.test(text)) return 'permission';
  if (/TIMEOUT_EXCEEDED|QUERY_WAS_CANCELLED|TimeoutError|aborted/i.test(text)) return 'timeout';
  if (/ILLEGAL_TYPE_OF_ARGUMENT|TYPE_MISMATCH|NO_COMMON_TYPE|CANNOT_CONVERT_TYPE|CANNOT_PARSE|ILLEGAL_COLUMN/i.test(text)) return 'type';
  return 'other';
}

/** Splits a key expression such as "a, toDate(b), c" at top-level commas. */
function keyParts(expr: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of expr) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Datasets and columns resolved in the output of EXPLAIN QUERY TREE (best effort). */
export function referencedFromQueryTree(tree: string): { datasets: string[]; fields: string[] } {
  const tables = new Map<string, string>();
  for (const m of tree.matchAll(/TABLE id: (\d+)[^\n]*?table_name: ([\w.]+)/g)) tables.set(m[1]!, m[2]!);
  const fields = new Set<string>();
  for (const m of tree.matchAll(/COLUMN id: \d+, column_name: (\w+)[^\n]*?source_id: (\d+)/g)) {
    const table = tables.get(m[2]!);
    if (table) fields.add(`${table.split('.').pop()}.${m[1]}`);
  }
  return { datasets: [...new Set(tables.values())].sort(), fields: [...fields].sort() };
}

function coerce(value: string, logical: string): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === 'true' || value === '1';
  return value;
}

/** Timestamps are formatted in UTC by the queries below. */
function toIso(value: string | number | boolean, logical: string): string | number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (logical === 'timestamp' && typeof value === 'string') {
    const d = new Date(`${value.replace(' ', 'T')}Z`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return value;
}

export class ClickHouseConnector implements Connector {
  readonly kind = 'clickhouse' as const;
  readonly dialect = 'clickhouse' as const;
  private readonly url: string;
  private readonly auth: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sampleRows: number;

  constructor(config: ClickHouseConfig) {
    this.url = config.url.replace(/\/+$/, '');
    // Basic auth travels with every request, so plain HTTP is accepted only on loopback.
    if (!/^https:\/\//.test(this.url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(this.url)) throw new Error('ClickHouse url must be an https:// endpoint');
    this.auth = `Basic ${Buffer.from(`${config.user}:${config.password}`).toString('base64')}`;
    this.fetch = config.fetch ?? fetch;
    this.timeoutMs = config.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
    this.sampleRows = Math.min(Math.max(config.sampleRows ?? 100_000, 1_000), 1_000_000);
  }

  async close(): Promise<void> {}

  /**
   * Settings sent with each request. A user whose profile is already read-only may
   * not change some of them; those are dropped once the server says so (the
   * profile then enforces read-only on its own).
   */
  private readonly settings = new Map<string, string>([
    // max_execution_time comes first: once readonly=1 applies, settings can no longer change.
    ['max_execution_time', ''],
    ['log_comment', LOG_COMMENT],
    ['wait_end_of_query', '1'],
    ['readonly', '1'],
  ]);

  /** Runs one statement and returns rows of its FORMAT JSON output. */
  async query(sql: string, timeoutMs = this.timeoutMs, format = true): Promise<Row[]> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.send(sql, timeoutMs, format);
      } catch (err) {
        const locked = err instanceof ClickHouseError && err.code === 'READONLY' ? /Cannot modify '(\w+)' setting in readonly mode/.exec(err.message)?.[1] : undefined;
        if (!locked || !this.settings.has(locked) || attempt > this.settings.size) throw err;
        this.settings.delete(locked);
      }
    }
  }

  private async send(sql: string, timeoutMs: number, format: boolean): Promise<Row[]> {
    const params = new URLSearchParams();
    for (const [k, v] of this.settings) params.set(k, k === 'max_execution_time' ? String(Math.max(1, Math.ceil(timeoutMs / 1000))) : v);
    let res: Response;
    try {
      res = await this.fetch(`${this.url}/?${params}`, {
        method: 'POST',
        headers: { authorization: this.auth, 'content-type': 'text/plain; charset=utf-8' },
        body: format ? `${sql}\nFORMAT JSON` : sql,
        signal: AbortSignal.timeout(timeoutMs + CLIENT_TIMEOUT_GRACE_MS),
      });
    } catch (err) {
      const name = (err as Error)?.name;
      throw new ClickHouseError(err instanceof Error ? err.message : String(err), name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT_EXCEEDED' : 'NETWORK');
    }
    const text = await res.text();
    if (!res.ok) {
      const code = /\(([A-Z_]+)\)/.exec(text)?.[1] ?? res.headers.get('x-clickhouse-exception-code') ?? `HTTP_${res.status}`;
      throw new ClickHouseError(text.replace(/\s*\(version [^)]*\)\s*$/, '').trim() || `HTTP ${res.status}`, code);
    }
    if (!format) return [{ text }];
    return (JSON.parse(text) as { data: Row[] }).data;
  }

  async test(): Promise<TestReport> {
    // Probes are quick; the source's own limit still applies when it is shorter.
    const probe = Math.min(30_000, this.timeoutMs);
    try {
      await this.query('SELECT currentUser() AS u', probe);
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: clickhouseErrorClass(err) };
    }
    const can = (sql: string) => this.query(sql, probe).then(() => true, () => false);
    const catalog = await can('SELECT 1 FROM system.columns LIMIT 1');
    const usage = await can('SELECT 1 FROM system.query_log LIMIT 1');
    // SELECT (or ALL) on anything but system; FINAL folds in grants that come through roles.
    const grants = await this.query('SHOW GRANTS FINAL', probe)
      .catch(() => this.query('SHOW GRANTS', probe))
      .then((rows) => rows.map((r) => String(Object.values(r)[0] ?? '')), () => [] as string[]);
    const select = grants.some((g) => {
      const m = /^GRANT\s+(.+?)\s+ON\s+(\S+)\s+TO\b/i.exec(g);
      if (!m || !/(^|,\s*)(SELECT|ALL)\b/i.test(m[1]!)) return false;
      const db = m[2]!.split('.')[0]!.replace(/`/g, '');
      return !SYSTEM_DATABASES.has(db);
    });
    const missing: string[] = [];
    if (!catalog) missing.push('SHOW TABLES, SHOW COLUMNS on included databases');
    if (!select) missing.push('SELECT on included databases (scan mode, join evidence)');
    if (!usage) missing.push('SELECT on system.query_log (usage)');
    return { connected: true, features: { catalog, scan: select, usage, explain: true }, missingGrants: missing };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const lines = [
      '-- User for the metadata collector. Catalog mode reads system.tables and system.columns only.',
      "-- readonly = 2: no writes, but the collector may still set its own statement timeout.",
      'CREATE USER metadata_collector IDENTIFIED WITH sha256_password BY :password SETTINGS readonly = 2;',
      'GRANT SHOW DATABASES, SHOW TABLES, SHOW COLUMNS ON :database.* TO metadata_collector;',
      '-- Optional: usage from the query log (texts are normalised before they leave the server).',
      'GRANT SELECT ON system.query_log TO metadata_collector;',
    ];
    if (mode === 'scan') lines.push('-- Scan mode: aggregates over a bounded sample, join evidence.', 'GRANT SELECT ON :database.* TO metadata_collector;');
    return lines.join('\n');
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const dbs = await this.query('SELECT name, comment FROM system.databases ORDER BY name').catch(() => this.query('SELECT name FROM system.databases ORDER BY name'));
    const included = dbs.filter((d) => !SYSTEM_DATABASES.has(str(d['name'])!) && selected([str(d['name'])!], options));
    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    for (const d of included) {
      const db = str(d['name'])!;
      try {
        datasets.push(...(await this.extractDatabase(db, options)));
      } catch {
        failedNamespaces.push([db]);
      }
    }
    return {
      namespaces: included.map((d) => ({ path: [str(d['name'])!], comment: str(d['comment']) || null })),
      datasets,
      lineage: [],
      usage: await this.usage(new Set(included.map((d) => str(d['name'])!))).catch(() => []),
      artifacts: [],
      failedNamespaces,
    };
  }

  private async extractDatabase(db: string, options: ExtractOptions): Promise<RawDataset[]> {
    const tables = await this.query(
      `SELECT name, engine, total_rows, comment, toUnixTimestamp(metadata_modification_time) AS meta_time, primary_key, sorting_key, sampling_key
       FROM system.tables WHERE database = ${lit(db)} AND NOT is_temporary AND NOT startsWith(name, '.inner') ORDER BY name`,
    );
    if (tables.length === 0) return [];
    const columns = await this.query(
      `SELECT table, name, position, type, comment
       FROM system.columns WHERE database = ${lit(db)} ORDER BY table, position`,
    );
    // Data freshness: the newest active part (metadata_modification_time only tracks DDL).
    const parts = await this.query(
      `SELECT table, toUnixTimestamp(max(modification_time)) AS t FROM system.parts WHERE database = ${lit(db)} AND active GROUP BY table`,
    ).catch(() => [] as Row[]);
    const partTime = new Map(parts.map((p) => [str(p['table'])!, Number(p['t'])]));

    const out: RawDataset[] = [];
    for (const t of tables) {
      const name = str(t['name'])!;
      const engine = str(t['engine']) ?? '';
      const cols = columns.filter((c) => str(c['table']) === name);
      const kind: RawDataset['kind'] =
        engine === 'View' || engine === 'LiveView' || engine === 'WindowView'
          ? 'view'
          : engine === 'MaterializedView'
            ? 'materialized_view'
            : engine === 'Dictionary'
              ? 'other'
              : /^(Kafka|RabbitMQ|NATS|S3|S3Queue|URL|File|HDFS|Hive|MySQL|PostgreSQL|MongoDB|ODBC|JDBC|Redis|SQLite|Iceberg|IcebergS3|DeltaLake|Hudi|AzureBlobStorage|AzureQueue|ExternalDistributed)$/.test(engine)
                ? 'external'
                : 'table';
      const rows = t['total_rows'] === null || t['total_rows'] === undefined ? null : Number(t['total_rows']);
      const fresh = partTime.get(name) ?? (t['meta_time'] ? Number(t['meta_time']) : 0);
      const ds: RawDataset = {
        namespace: [db],
        name,
        kind,
        // total_rows comes from part metadata for MergeTree: what count() returns without FINAL.
        rowCount: rows,
        rowCountQuality: rows === null ? null : 'exact',
        comment: str(t['comment']) || null,
        freshnessAt: fresh > 0 ? new Date(fresh * 1000).toISOString() : null,
        keys: { primary: this.primaryKey(t, cols), unique: [], foreign: [] },
        fields: cols.map((c): RawField => {
          const nativeType = str(c['type'])!;
          const { logicalType, nullable } = clickhouseType(nativeType);
          return { name: str(c['name'])!, ordinal: Number(c['position']), nativeType, logicalType, nullable, comment: str(c['comment']) || null };
        }),
      };
      if (options.scanAllowed && (kind === 'table' || kind === 'materialized_view')) await this.scanDataset(ds, str(t['sampling_key']) ?? '').catch(() => undefined);
      out.push(ds);
    }
    return out;
  }

  /**
   * The primary (sparse index) key, in key order. It orders and indexes rows but
   * does not enforce uniqueness; ClickHouse has no unique or foreign keys.
   */
  private primaryKey(t: Row, cols: Row[]): string[] {
    const expr = str(t['primary_key']) || str(t['sorting_key']) || '';
    const names = new Set(cols.map((c) => str(c['name'])!));
    // Expression parts such as intHash32(id) are not columns; keep the plain columns in key order.
    return keyParts(expr)
      .map((p) => p.replace(/^`(.*)`$/, '$1'))
      .filter((p) => names.has(p));
  }

  /** Column statistics over the table when small, otherwise over a bounded sample. */
  private async scanDataset(ds: RawDataset, samplingKey: string): Promise<void> {
    if (ds.fields.length === 0) return;
    const table = qualified(ds.namespace, ds.name);
    let rows = ds.rowCount;
    if (rows === null) {
      const [c] = await this.query(`SELECT count() AS n FROM ${table}`);
      rows = Number(c?.['n'] ?? 0);
      ds.rowCount = rows;
      ds.rowCountQuality = 'exact';
    }
    if (rows === 0) return;
    const n = this.sampleRows;
    const cols = ds.fields.map((f) => ident(f.name)).join(', ');
    const sampled = rows > n;
    // SAMPLE reads a fraction of granules; without a sampling key, a random top-n keeps memory bounded.
    const source = !sampled
      ? table
      : samplingKey
        ? `(SELECT ${cols} FROM ${table} SAMPLE ${Math.min(1, (n * 1.2) / rows).toFixed(6)} LIMIT ${n})`
        : `(SELECT ${cols} FROM ${table} ORDER BY rand() LIMIT ${n})`;
    const quality = sampled ? 'sampled' : 'exact';
    const comparable = (f: RawField) => !['json', 'binary', 'array', 'other'].includes(f.logicalType);
    const text = (f: RawField, expr: string) => (f.logicalType === 'timestamp' ? `toString(toTimeZone(${expr}, 'UTC'))` : `toString(${expr})`);
    const parts = ds.fields.flatMap((f, i) => {
      const c = ident(f.name);
      return [
        `countIf(isNull(${c})) AS n${i}`,
        comparable(f) ? `uniqExact(${c}) AS d${i}` : `NULL AS d${i}`,
        `avg(length(toString(${c}))) AS l${i}`,
        comparable(f) ? `${text(f, `min(${c})`)} AS lo${i}` : `NULL AS lo${i}`,
        comparable(f) ? `${text(f, `max(${c})`)} AS hi${i}` : `NULL AS hi${i}`,
      ];
    });
    const [agg] = await this.query(`SELECT count() AS total, ${parts.join(', ')} FROM ${source}`);
    if (!agg) return;
    const total = Number(agg['total'] ?? 0);
    for (const [i, f] of ds.fields.entries()) {
      const distinct = agg[`d${i}`] === null ? null : Number(agg[`d${i}`]);
      const nonNullTotal = total - Number(agg[`n${i}`] ?? 0);
      f.stats = { nullFraction: total ? Number(agg[`n${i}`] ?? 0) / total : 0, distinctCount: distinct, avgLength: agg[`l${i}`] === null ? null : Number(agg[`l${i}`]), quality };
      // Distinct over a sample is compared with the sample size, not the table size.
      f.rowCount = total;
      const lo = str(agg[`lo${i}`]);
      const hi = str(agg[`hi${i}`]);
      // min/max ignore NULLs and return the type default when every value is NULL.
      f.range = lo !== null && hi !== null && nonNullTotal > 0 ? { min: toIso(coerce(lo, f.logicalType), f.logicalType), max: toIso(coerce(hi, f.logicalType), f.logicalType) } : null;
      if (comparable(f) && distinct !== null && distinct <= TOP_K - 1) {
        const c = ident(f.name);
        const top = await this.query(`SELECT ${text(f, c)} AS v, count() AS n FROM ${source} WHERE ${c} IS NOT NULL GROUP BY v ORDER BY n DESC, v LIMIT ${TOP_K}`);
        f.topValues = top.map((r) => ({ v: coerce(str(r['v']) ?? '', f.logicalType), n: Number(r['n']) }));
      } else f.topValues = null;
    }
  }

  /**
   * Usage from 30 days of the query log, one row per normalised query shape.
   * normalizeQuery replaces literals on the server, so only names and counts arrive.
   */
  private async usage(databases: Set<string>): Promise<RawUsage[]> {
    const rows = await this.query(
      `SELECT normalizeQuery(any(query)) AS q, any(current_database) AS db, count() AS n FROM system.query_log
       WHERE event_date >= today() - 30 AND type = 'QueryFinish' AND query_kind = 'Select' AND is_initial_query AND log_comment != ${lit(LOG_COMMENT)}
       GROUP BY normalized_query_hash ORDER BY n DESC LIMIT 5000`,
    );
    const queries = rows.map((r) => {
      const db = str(r['db']);
      let q = (str(r['q']) ?? '').replace(/`/g, '');
      if (db) q = q.replace(/\b(from|join)\s+(?![\w$]+\.)([A-Za-z_][\w$]*)/gi, (_m, kw: string, t: string) => `${kw} ${db}.${t}`);
      return { text: q, calls: Number(r['n'] ?? 1) };
    });
    const flat = (ns: string[]) => [ns[1]!];
    return usageFromQueries('', queries)
      .filter((u) => databases.has(u.dataset.namespace[1]!))
      .map((u) => ({
        ...u,
        dataset: { namespace: flat(u.dataset.namespace), name: u.dataset.name },
        joins: u.joins.map((j) => ({ ...j, with: { namespace: flat(j.with.namespace), name: j.with.name } })),
      }));
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const l = qualified(input.left.dataset.namespace, input.left.dataset.name);
    const r = qualified(input.right.dataset.namespace, input.right.dataset.name);
    const key = (cols: string[]) => (cols.length === 1 ? `toString(${ident(cols[0]!)})` : `concatWithSeparator('\\x01', ${cols.map((c) => `toString(${ident(c)})`).join(', ')})`);
    const notNull = (cols: string[]) => cols.map((c) => `${ident(c)} IS NOT NULL`).join(' AND ');
    const n = Math.max(1, Math.min(Math.floor(input.sampleSize), 100_000));
    const seed = Math.floor(input.seed);
    const lk = `(SELECT DISTINCT ${key(input.left.fields)} AS k FROM ${l} WHERE ${notNull(input.left.fields)})`;
    const rv = `(SELECT ${key(input.right.fields)} AS k FROM ${r} WHERE ${notNull(input.right.fields)})`;
    const [res] = await this.query(
      `WITH ls AS (SELECT k FROM ${lk} ORDER BY cityHash64(k, ${seed}) LIMIT ${n})
       SELECT (SELECT count() FROM ls) AS total,
              (SELECT count() FROM ls WHERE k IN ${rv}) AS matched,
              (SELECT uniqExact(k) FROM ${rv}) AS r_distinct,
              (SELECT count() FROM ${rv}) AS r_rows,
              (SELECT count() FROM ${lk}) AS l_distinct`,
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

  async validateSql(sql: string, timeoutMs: number): Promise<SqlValidation> {
    const body = sql.trim().replace(/;\s*$/, '');
    const timeout = Math.min(timeoutMs, 60_000);
    const fail = (err: unknown): SqlValidation => ({ status: 'fail', errorClass: clickhouseErrorClass(err), message: scrubLiterals(err instanceof Error ? err.message : String(err)), referenced: { datasets: [], fields: [] } });
    try {
      // EXPLAIN SYNTAX parses; EXPLAIN PLAN resolves names and types. Neither reads table data
      // (scalar subqueries may be folded during analysis; readonly=1 still applies).
      await this.query(`EXPLAIN SYNTAX ${body}`, timeout, false);
      const plan = (await this.query(`EXPLAIN PLAN ${body}`, timeout, false))[0]?.['text'];
      const tree = await this.query(`EXPLAIN QUERY TREE ${body}`, timeout, false).then((r) => String(r[0]?.['text'] ?? ''), () => '');
      const referenced = referencedFromQueryTree(tree);
      if (referenced.datasets.length === 0) {
        for (const m of String(plan ?? '').matchAll(/ReadFrom\w+ \(([\w.]+)\)/g)) referenced.datasets.push(m[1]!);
        referenced.datasets.sort();
      }
      return { status: 'pass', referenced };
    } catch (err) {
      return fail(err);
    }
  }
}
