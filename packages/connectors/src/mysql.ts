import mysql from 'mysql2/promise';
import { scrubLiterals, type RawField } from '@ctx/policy';
import type { LogicalType } from '@ctx/protocol';
import { usageFromQueries } from './postgres.ts';
import { CLIENT_TIMEOUT_GRACE_MS, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS, type Connector, type ExtractOptions, type JoinEvidence, type JoinEvidenceInput, type RawDataset, type RawSource, type RawUsage, type SourceTimeouts, type SqlValidation, type TestReport } from './types.ts';

// MySQL connector (mysql2, namespace [schema]). Catalog mode reads
// information_schema and index cardinality; scan mode runs aggregates over a
// bounded sample and needs SELECT. Values read here stay in memory and reach
// the payload only through the redactor.

export interface MySqlConfig extends SourceTimeouts {
  connectionString: string;
  /**
   * Lets the driver fetch the server's RSA key for `caching_sha2_password` or
   * `sha256_password` when the connection has no TLS. Off by default: over plain TCP
   * anyone on the path can substitute the key and recover the password. Set only from
   * the source option of the same name, never from the URI.
   */
  allowPublicKeyRetrieval?: boolean | undefined;
}

type Row = Record<string, unknown>;

const SYSTEM_SCHEMAS = ['mysql', 'sys', 'information_schema', 'performance_schema'];
const TOP_K = 51; // one more than the payload limit, so "more than 50" is detectable
const SAMPLE_ROWS = 100_000;

const ident = (s: string) => `\`${s.replace(/`/g, '``')}\``;
const qualified = (schema: string, table: string) => `${ident(schema)}.${ident(table)}`;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : Buffer.isBuffer(v) ? v.toString('utf8') : String(v));

/**
 * How the connection is encrypted, from the URI's `ssl` parameter:
 *   `ssl=true`   TLS with certificate verification, required (refused without it);
 *   (absent)     TLS whenever the server offers it, without verifying the certificate,
 *                as MySQL's own clients do by default; plain only when the server has no TLS;
 *   `ssl=false`  never TLS.
 */
export type MySqlTls = 'verify' | 'preferred' | 'off';

export interface MySqlOptions {
  uri: string;
  tls: MySqlTls;
  ssl?: { rejectUnauthorized: boolean };
  allowPublicKeyRetrieval?: true;
}

/**
 * mysql2 options from a mysql:// URI. The `ssl` flag is taken out of the URI (mysql2
 * wants an object there). mysql2 would also read `allowPublicKeyRetrieval` from the
 * URI, so it is refused there: it is set only through the source option.
 */
export function mysqlOptions(connectionString: string, opts: { allowPublicKeyRetrieval?: boolean | undefined } = {}): MySqlOptions {
  const url = new URL(connectionString);
  for (const name of [...url.searchParams.keys()]) {
    if (name.toLowerCase() === 'allowpublickeyretrieval') throw new Error('set allowPublicKeyRetrieval as a source option, not in the connection URI');
  }
  const ssl = url.searchParams.get('ssl');
  url.searchParams.delete('ssl');
  const uri = url.toString();
  const keyRetrieval = opts.allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true as const } : {};
  if (ssl === 'true' || ssl === '1') return { uri, tls: 'verify', ssl: { rejectUnauthorized: true }, ...keyRetrieval };
  if (ssl === 'false' || ssl === '0') return { uri, tls: 'off', ...keyRetrieval };
  if (ssl !== null) throw new Error(`ssl must be true or false in the connection URI, not ${JSON.stringify(ssl)}`);
  return { uri, tls: 'preferred', ssl: { rejectUnauthorized: false }, ...keyRetrieval };
}

export function mysqlLogicalType(columnType: string): LogicalType {
  const t = columnType.toLowerCase();
  if (/^tinyint\(1\)/.test(t) || /^(bool|boolean)\b/.test(t)) return 'boolean';
  if (/^(tinyint|smallint|mediumint|int|integer|bigint|year)\b/.test(t)) return 'integer';
  if (/^(decimal|numeric|float|double|real)\b/.test(t)) return 'number';
  if (/^date$/.test(t)) return 'date';
  if (/^(datetime|timestamp)\b/.test(t)) return 'timestamp';
  if (/^time\b/.test(t)) return 'time';
  if (/^json\b/.test(t)) return 'json';
  if (/^(binary|varbinary|tinyblob|blob|mediumblob|longblob|bit)\b/.test(t)) return 'binary';
  if (/^(char|varchar|tinytext|text|mediumtext|longtext|enum|set)\b/.test(t)) return 'string';
  return 'other';
}

function coerce(value: string, logical: string): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === '1' || value === 'true';
  return value;
}

/** Session time zone is UTC, so DATETIME and TIMESTAMP text is read as UTC. */
function toIso(value: string | number | boolean, logical: string): string | number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (logical === 'timestamp' && typeof value === 'string') {
    const d = new Date(`${value.replace(' ', 'T')}Z`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return value;
}

/** Decodes a value from a histogram bucket ("base64:type254:YWJj" for strings). */
function histogramValue(v: unknown): string | number | null {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return null;
  const m = /^base64:type\d+:(.*)$/.exec(v);
  return m ? Buffer.from(m[1]!, 'base64').toString('utf8') : v;
}

export function mysqlErrorClass(err: unknown): NonNullable<SqlValidation['errorClass']> {
  const e = err as { errno?: number; code?: string } | null;
  const errno = e?.errno ?? 0;
  const code = e?.code ?? '';
  if (errno === 1064 || errno === 1149) return 'syntax';
  if ([1146, 1054, 1049, 1305, 1109, 1051].includes(errno)) return 'unknown_object';
  if ([1142, 1143, 1044, 1045, 1227, 1370, 1792].includes(errno)) return 'permission';
  if ([3024, 1317, 1969].includes(errno) || code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code === 'ETIMEDOUT') return 'timeout';
  if ([1366, 1292, 1267, 1271, 3140, 1690, 1241].includes(errno)) return 'type';
  return 'other';
}

/**
 * Why a MySQL connection failed: `auth` for a refused login (1045 wrong user or
 * password, 1044 no access to the database, 1698 socket or plugin login refused),
 * `network` when the host cannot be reached, otherwise the statement error class.
 */
export function mysqlSourceErrorClass(err: unknown): string {
  const e = err as { errno?: number; code?: string } | null;
  if ([1045, 1044, 1698].includes(e?.errno ?? 0)) return 'auth';
  // The login needs the server's RSA key over a connection without TLS (allowPublicKeyRetrieval is off).
  if (e?.code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') return 'auth';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(e?.code ?? '')) return 'network';
  return mysqlErrorClass(err);
}

/** Datasets and fields named in the rewritten query that EXPLAIN leaves in SHOW WARNINGS (best effort). */
export function referencedFromRewrite(text: string): { datasets: string[]; fields: string[] } {
  const datasets = new Set<string>();
  const fields = new Set<string>();
  const aliases = new Map<string, string>();
  for (const m of text.matchAll(/(?<![.`])`((?:[^`]|``)+)`\.`((?:[^`]|``)+)`(?:\s+`((?:[^`]|``)+)`)?(?!\.)/g)) {
    // A two-part name not followed by a dot is a table reference: `schema`.`table` [`alias`].
    const [, schema, table, alias] = m as unknown as [string, string, string, string | undefined];
    datasets.add(`${schema}.${table}`);
    aliases.set(alias ?? table, table);
  }
  for (const m of text.matchAll(/`((?:[^`]|``)+)`\.`((?:[^`]|``)+)`\.`((?:[^`]|``)+)`/g)) {
    const [, , owner, col] = m as unknown as [string, string, string, string];
    fields.add(`${aliases.get(owner) ?? owner}.${col}`);
  }
  return { datasets: [...datasets].sort(), fields: [...fields].sort() };
}

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

/**
 * Digest texts look like "SELECT `o` . `id` FROM `shop` . `orders` `o` WHERE ...".
 * Names are made plain and unqualified tables get the digest's schema, so the
 * shared parser sees "schema.table".
 */
function normaliseDigest(text: string, schema: string | null): string {
  let q = text.replace(/`/g, '').replace(/\s*\.\s*/g, '.').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
  if (schema) q = q.replace(/\b(from|join)\s+(?![\w$]+\.)([A-Za-z_][\w$]*)/gi, (_m, kw: string, t: string) => `${kw} ${schema}.${t}`);
  return q;
}

export class MySqlConnector implements Connector {
  readonly kind = 'mysql' as const;
  readonly dialect = 'mysql' as const;
  private pool: mysql.Pool;
  private readonly poolOptions: mysql.PoolOptions;
  private readonly tls: MySqlTls;
  /** Set once a preferred-TLS source turned out to have no TLS; later connections are plain. */
  private plain: Promise<void> | null = null;
  private readonly timeoutMs: number;
  private sessionSql = "SET SESSION time_zone = '+00:00', MAX_EXECUTION_TIME = %t, information_schema_stats_expiry = 0";

  constructor(config: MySqlConfig) {
    const { tls, ...opts } = mysqlOptions(config.connectionString, { allowPublicKeyRetrieval: config.allowPublicKeyRetrieval });
    this.tls = tls;
    this.poolOptions = {
      ...opts,
      connectionLimit: 2,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      multipleStatements: false,
      connectAttributes: { program_name: 'metadata-collector' },
      connectTimeout: config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    };
    this.pool = mysql.createPool(this.poolOptions);
    this.timeoutMs = config.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  }

  /**
   * A pooled connection. With preferred TLS, a server that has no TLS at all is
   * connected to in plain once it says so (never on any other failure, so a TLS error
   * is not turned into an unencrypted retry); test() reports it.
   */
  private async connection(): Promise<mysql.PoolConnection> {
    try {
      return await this.pool.getConnection();
    } catch (err) {
      if (this.tls !== 'preferred' || (err as { code?: string }).code !== 'HANDSHAKE_NO_SSL_SUPPORT') throw err;
      this.plain ??= (async () => {
        const old = this.pool;
        const plain = { ...this.poolOptions };
        delete plain.ssl;
        this.pool = mysql.createPool(plain);
        await old.end().catch(() => undefined);
      })();
      await this.plain;
      return this.pool.getConnection();
    }
  }

  /** What the connection's security rests on, for `collector test`. */
  private transportWarnings(): string[] {
    const warnings: string[] = [];
    if (this.plain || this.tls === 'off') warnings.push('the connection is not encrypted (the server offers no TLS, or ssl=false)');
    else if (this.tls === 'preferred') warnings.push('TLS without certificate verification; set ssl=true in the connection URI to verify the server');
    if (this.poolOptions.allowPublicKeyRetrieval && (this.plain || this.tls === 'off')) warnings.push("allowPublicKeyRetrieval is on: the server's RSA key is fetched without TLS");
    return warnings;
  }

  /** Every statement carries a client-side guard past the server's MAX_EXECUTION_TIME. */
  private run(conn: mysql.PoolConnection, sql: string, timeoutMs: number, values: unknown[] = []) {
    return conn.query({ sql, values, timeout: timeoutMs + CLIENT_TIMEOUT_GRACE_MS });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** UTC session, a statement timeout, and fresh (not cached) table statistics. */
  private async prepare(conn: mysql.PoolConnection, timeoutMs: number): Promise<void> {
    const t = String(Math.max(1, Math.floor(timeoutMs)));
    try {
      await this.run(conn, this.sessionSql.replace('%t', t), timeoutMs);
    } catch (err) {
      if (mysqlErrorClass(err) === 'timeout') throw err;
      // Older servers and forks lack some of these variables; keep what is portable.
      this.sessionSql = "SET SESSION time_zone = '+00:00'";
      await this.run(conn, this.sessionSql, timeoutMs);
    }
  }

  private async query<T extends Row = Row>(sql: string, values: unknown[] = [], timeoutMs = this.timeoutMs): Promise<T[]> {
    const conn = await this.connection();
    let broken = false;
    try {
      await this.prepare(conn, timeoutMs);
      const [rows] = await this.run(conn, sql, timeoutMs, values);
      return rows as T[];
    } catch (err) {
      broken = mysqlErrorClass(err) === 'timeout';
      throw err;
    } finally {
      if (broken) conn.destroy();
      else conn.release();
    }
  }

  async test(): Promise<TestReport> {
    try {
      await this.query('SELECT 1 AS ok');
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: mysqlSourceErrorClass(err) };
    }
    const grants = (await this.query('SHOW GRANTS').catch(() => [] as Row[])).map((r) => String(Object.values(r)[0] ?? ''));
    // SELECT (or ALL) on *.* or on a user schema; grants on system schemas do not count.
    const select = grants.some((g) => {
      const m = /^GRANT\s+(.+?)\s+ON\s+(\S+)\s+TO\b/i.exec(g);
      if (!m || !/\b(SELECT|ALL PRIVILEGES)\b/i.test(m[1]!)) return false;
      const schema = m[2]!.split('.')[0]!.replace(/`/g, '');
      return schema === '*' || !SYSTEM_SCHEMAS.includes(schema.toLowerCase());
    });
    const usage = await this.query('SELECT 1 FROM performance_schema.events_statements_summary_by_digest LIMIT 1').then(() => true, () => false);
    const missing: string[] = [];
    if (!select) missing.push('SELECT on included schemas (scan mode, join evidence)');
    if (!usage) missing.push('SELECT on performance_schema.events_statements_summary_by_digest (usage)');
    const warnings = this.transportWarnings();
    return { connected: true, features: { catalog: true, scan: select, usage, explain: true }, missingGrants: missing, ...(warnings.length ? { warnings } : {}) };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const lines = [
      '-- User for the metadata collector. Catalog mode reads information_schema only.',
      '-- information_schema shows a column only to users holding some privilege on it;',
      '-- REFERENCES and SHOW VIEW give that visibility without reading rows.',
      "CREATE USER 'metadata_collector'@'%' IDENTIFIED BY :password;",
      "GRANT REFERENCES, SHOW VIEW ON :schema.* TO 'metadata_collector'@'%';",
      '-- Optional: usage from normalised statement digests (no literals).',
      "GRANT SELECT ON performance_schema.events_statements_summary_by_digest TO 'metadata_collector'@'%';",
    ];
    if (mode === 'scan') lines.push('-- Scan mode: aggregates over a bounded sample, join evidence.', "GRANT SELECT ON :schema.* TO 'metadata_collector'@'%';");
    return lines.join('\n');
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const schemas = await this.query<{ name: string }>(
      `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN (?) ORDER BY SCHEMA_NAME`,
      [SYSTEM_SCHEMAS],
    );
    const included = schemas.map((s) => str(s.name)!).filter((s) => selected([s], options));
    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    for (const schema of included) {
      try {
        datasets.push(...(await this.extractSchema(schema, options)));
      } catch {
        failedNamespaces.push([schema]);
      }
    }
    return {
      namespaces: included.map((s) => ({ path: [s], comment: null })),
      datasets,
      lineage: [],
      usage: await this.usage(new Set(included)).catch(() => []),
      artifacts: [],
      failedNamespaces,
    };
  }

  private async extractSchema(schema: string, options: ExtractOptions): Promise<RawDataset[]> {
    const tables = await this.query(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rows_est, TABLE_COMMENT AS comment,
              UNIX_TIMESTAMP(UPDATE_TIME) AS updated
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
      [schema],
    );
    if (tables.length === 0) return [];
    const columns = await this.query(
      `SELECT TABLE_NAME AS t, COLUMN_NAME AS name, ORDINAL_POSITION AS ord, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [schema],
    );
    const keys = await this.query(
      `SELECT tc.TABLE_NAME AS t, tc.CONSTRAINT_NAME AS name, tc.CONSTRAINT_TYPE AS type, k.COLUMN_NAME AS col,
              k.REFERENCED_TABLE_SCHEMA AS ref_schema, k.REFERENCED_TABLE_NAME AS ref_table, k.REFERENCED_COLUMN_NAME AS ref_col
       FROM information_schema.TABLE_CONSTRAINTS tc
       JOIN information_schema.KEY_COLUMN_USAGE k
         ON k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME AND k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
       WHERE tc.TABLE_SCHEMA = ? AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
       ORDER BY tc.TABLE_NAME, tc.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [schema],
    );
    // CARDINALITY of the first column of an index is its distinct-value estimate.
    const cardinality = await this.query(
      `SELECT TABLE_NAME AS t, COLUMN_NAME AS col, MAX(CARDINALITY) AS n FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND SEQ_IN_INDEX = 1 AND CARDINALITY IS NOT NULL GROUP BY TABLE_NAME, COLUMN_NAME`,
      [schema],
    ).catch(() => [] as Row[]);
    const cardByCol = new Map(cardinality.map((c) => [`${str(c['t'])}\u0000${str(c['col'])}`, Number(c['n'])]));
    // Histograms exist only where someone ran ANALYZE TABLE ... UPDATE HISTOGRAM.
    const histograms = await this.query(
      `SELECT TABLE_NAME AS t, COLUMN_NAME AS col, HISTOGRAM AS h FROM information_schema.COLUMN_STATISTICS WHERE SCHEMA_NAME = ?`,
      [schema],
    ).catch(() => [] as Row[]);
    const histByCol = new Map(histograms.map((h) => [`${str(h['t'])}\u0000${str(h['col'])}`, (typeof h['h'] === 'string' ? JSON.parse(h['h']) : h['h']) as Record<string, unknown>]));

    const out: RawDataset[] = [];
    for (const t of tables) {
      const name = str(t['name'])!;
      const type = str(t['type']) ?? '';
      const isView = type === 'VIEW' || type === 'SYSTEM VIEW';
      const rowsEst = t['rows_est'] === null || isView ? null : Number(t['rows_est']);
      const cons = keys.filter((k) => str(k['t']) === name);
      const byName = new Map<string, Row[]>();
      for (const c of cons) byName.set(`${str(c['type'])}\u0000${str(c['name'])}`, [...(byName.get(`${str(c['type'])}\u0000${str(c['name'])}`) ?? []), c]);
      const groups = (kind: string) => [...byName.entries()].filter(([k]) => k.startsWith(`${kind}\u0000`)).map(([, g]) => g);
      const comment = str(t['comment']);
      const ds: RawDataset = {
        namespace: [schema],
        name,
        kind: isView ? 'view' : str(t['engine'])?.toUpperCase() === 'FEDERATED' ? 'external' : 'table',
        rowCount: rowsEst,
        rowCountQuality: rowsEst === null ? null : 'estimated',
        comment: comment && !(isView && comment === 'VIEW') ? comment : null,
        freshnessAt: t['updated'] ? new Date(Number(t['updated']) * 1000).toISOString() : null,
        keys: {
          primary: groups('PRIMARY KEY')[0]?.map((c) => str(c['col'])!) ?? [],
          unique: groups('UNIQUE').map((g) => g.map((c) => str(c['col'])!)),
          foreign: groups('FOREIGN KEY')
            .filter((g) => g[0]!['ref_table'])
            .map((g) => ({ fields: g.map((c) => str(c['col'])!), refNamespace: [str(g[0]!['ref_schema'])!], ref: str(g[0]!['ref_table'])!, refFields: g.map((c) => str(c['ref_col'])!) })),
        },
        fields: columns
          .filter((c) => str(c['t']) === name)
          .map((c): RawField => {
            const nativeType = str(c['type'])!;
            const logicalType = mysqlLogicalType(nativeType);
            const colName = str(c['name'])!;
            const field: RawField = { name: colName, ordinal: Number(c['ord']), nativeType, logicalType, nullable: c['nullable'] === 'YES', comment: str(c['comment']) || null };
            const card = cardByCol.get(`${name}\u0000${colName}`);
            const hist = histByCol.get(`${name}\u0000${colName}`);
            if (card !== undefined || hist) {
              field.stats = { nullFraction: typeof hist?.['null-values'] === 'number' ? hist['null-values'] : null, distinctCount: card ?? null, avgLength: null, quality: 'estimated' };
            }
            if (hist) applyHistogram(field, hist, rowsEst);
            return field;
          }),
      };
      const hasStats = ds.fields.some((f) => f.stats);
      if ((options.profile === 'scan' || !hasStats) && options.scanAllowed && !isView) await this.scanDataset(ds).catch(() => undefined);
      out.push(ds);
    }
    return out;
  }

  /** Exact aggregates when the table is small; otherwise over a random sample of SAMPLE_ROWS rows. */
  private async scanDataset(ds: RawDataset): Promise<void> {
    const table = qualified(ds.namespace[0]!, ds.name);
    if (ds.fields.length === 0) return;
    let rows = ds.rowCount ?? 0;
    let source = table;
    let quality: 'exact' | 'sampled' = 'exact';
    if (rows <= SAMPLE_ROWS * 2) {
      const [c] = await this.query('SELECT COUNT(*) AS n FROM ' + table);
      rows = Number(c?.['n'] ?? 0);
      ds.rowCount = rows;
      ds.rowCountQuality = 'exact';
    }
    if (rows > SAMPLE_ROWS) {
      // One pass with an early stop; no sort of the whole table.
      const p = Math.min(1, (SAMPLE_ROWS * 1.2) / rows);
      source = `(SELECT * FROM ${table} WHERE RAND(42) < ${p} LIMIT ${SAMPLE_ROWS}) AS s`;
      quality = 'sampled';
    }
    const comparable = (f: RawField) => !['json', 'binary', 'array', 'other'].includes(f.logicalType);
    const parts = ds.fields.flatMap((f, i) => {
      const c = ident(f.name);
      const len = f.logicalType === 'binary' ? `LENGTH(${c})` : `CHAR_LENGTH(CAST(${c} AS CHAR))`;
      return [
        `SUM(${c} IS NULL) AS n${i}`,
        comparable(f) ? `COUNT(DISTINCT ${c}) AS d${i}` : `NULL AS d${i}`,
        `AVG(${len}) AS l${i}`,
        comparable(f) ? `CAST(MIN(${c}) AS CHAR) AS lo${i}` : `NULL AS lo${i}`,
        comparable(f) ? `CAST(MAX(${c}) AS CHAR) AS hi${i}` : `NULL AS hi${i}`,
      ];
    });
    const [agg] = await this.query(`SELECT COUNT(*) AS total, ${parts.join(', ')} FROM ${source}`);
    if (!agg) return;
    const total = Number(agg['total'] ?? 0);
    for (const [i, f] of ds.fields.entries()) {
      const distinct = agg[`d${i}`] === null ? null : Number(agg[`d${i}`]);
      f.stats = { nullFraction: total ? Number(agg[`n${i}`] ?? 0) / total : 0, distinctCount: distinct, avgLength: agg[`l${i}`] === null ? null : Number(agg[`l${i}`]), quality };
      // Distinct over a sample is compared with the sample size, not the table size.
      f.rowCount = total;
      const lo = str(agg[`lo${i}`]);
      const hi = str(agg[`hi${i}`]);
      f.range = lo !== null && hi !== null ? { min: toIso(coerce(lo, f.logicalType), f.logicalType), max: toIso(coerce(hi, f.logicalType), f.logicalType) } : null;
      if (comparable(f) && distinct !== null && distinct <= TOP_K - 1) {
        const c = ident(f.name);
        const top = await this.query(`SELECT CAST(${c} AS CHAR) AS v, COUNT(*) AS n FROM ${source} WHERE ${c} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_K}`);
        f.topValues = top.map((r) => ({ v: coerce(str(r['v']) ?? '', f.logicalType), n: Number(r['n']) }));
      } else f.topValues = null;
    }
  }

  /** Usage from statement digests of the last 30 days; digests carry no literals. */
  private async usage(schemas: Set<string>): Promise<RawUsage[]> {
    const rows = await this.query(
      `SELECT SCHEMA_NAME AS s, DIGEST_TEXT AS q, COUNT_STAR AS n FROM performance_schema.events_statements_summary_by_digest
       WHERE DIGEST_TEXT IS NOT NULL AND (DIGEST_TEXT LIKE 'SELECT%' OR DIGEST_TEXT LIKE 'WITH%') AND LAST_SEEN >= NOW() - INTERVAL 30 DAY
       ORDER BY COUNT_STAR DESC LIMIT 5000`,
    );
    const usage = usageFromQueries('', rows.map((r) => ({ text: normaliseDigest(str(r['q'])!, str(r['s'])), calls: Number(r['n'] ?? 1) })));
    const flat = (ns: string[]) => [ns[1]!];
    return usage
      .filter((u) => schemas.has(u.dataset.namespace[1]!))
      .map((u) => ({
        ...u,
        dataset: { namespace: flat(u.dataset.namespace), name: u.dataset.name },
        joins: u.joins.map((j) => ({ ...j, with: { namespace: flat(j.with.namespace), name: j.with.name } })),
      }));
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const l = qualified(input.left.dataset.namespace[0]!, input.left.dataset.name);
    const r = qualified(input.right.dataset.namespace[0]!, input.right.dataset.name);
    const tuple = (cols: string[], alias: string) => (cols.length === 1 ? `CAST(${alias}.${ident(cols[0]!)} AS CHAR)` : `CONCAT_WS(CHAR(1), ${cols.map((c) => `CAST(${alias}.${ident(c)} AS CHAR)`).join(', ')})`);
    const notNull = (cols: string[], alias: string) => cols.map((c) => `${alias}.${ident(c)} IS NOT NULL`).join(' AND ');
    const n = Math.max(1, Math.min(Math.floor(input.sampleSize), 100_000));
    const [res] = await this.query(
      `WITH l AS (SELECT DISTINCT ${tuple(input.left.fields, 'a')} AS k FROM ${l} a WHERE ${notNull(input.left.fields, 'a')}),
            ls AS (SELECT k FROM l ORDER BY MD5(CONCAT(k, ?)) LIMIT ${n}),
            rv AS (SELECT ${tuple(input.right.fields, 'b')} AS k FROM ${r} b WHERE ${notNull(input.right.fields, 'b')})
       SELECT (SELECT COUNT(*) FROM ls) AS total,
              (SELECT COUNT(*) FROM ls WHERE ls.k IN (SELECT k FROM rv)) AS matched,
              (SELECT COUNT(DISTINCT k) FROM rv) AS r_distinct,
              (SELECT COUNT(*) FROM rv) AS r_rows,
              (SELECT COUNT(*) FROM l) AS l_distinct`,
      [String(Math.floor(input.seed))],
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
    const timeout = Math.min(Math.floor(timeoutMs), 60_000);
    let conn: mysql.PoolConnection | undefined;
    let broken = false;
    try {
      conn = await this.connection();
      await this.prepare(conn, timeout);
      await this.run(conn, 'START TRANSACTION READ ONLY', timeout);
      // multipleStatements is off, so a second statement is a syntax error; EXPLAIN never executes the query.
      await this.run(conn, `EXPLAIN ${sql.trim().replace(/;\s*$/, '')}`, timeout);
      const [warnings] = await this.run(conn, 'SHOW WARNINGS', timeout);
      const rewrite = (warnings as Row[]).filter((w) => Number(w['Code']) === 1003).map((w) => str(w['Message']) ?? '').join('\n');
      return { status: 'pass', referenced: referencedFromRewrite(rewrite) };
    } catch (err) {
      broken = mysqlErrorClass(err) === 'timeout';
      return { status: 'fail', errorClass: mysqlErrorClass(err), message: scrubLiterals(err instanceof Error ? err.message : String(err)), referenced: { datasets: [], fields: [] } };
    } finally {
      if (broken) conn?.destroy();
      else if (conn) {
        await this.run(conn, 'ROLLBACK', timeout).catch(() => undefined);
        conn.release();
      }
    }
  }
}

function applyHistogram(field: RawField, hist: Record<string, unknown>, rows: number | null): void {
  const buckets = Array.isArray(hist['buckets']) ? (hist['buckets'] as unknown[][]) : [];
  if (buckets.length === 0) return;
  const lt = field.logicalType;
  if (hist['histogram-type'] === 'singleton') {
    // Singleton buckets are [value, cumulative frequency]; one bucket per distinct value.
    const values = buckets.map((b, i) => ({ v: histogramValue(b[0]), f: Number(b[1]) - (i > 0 ? Number(buckets[i - 1]![1]) : 0) }));
    if (field.stats) field.stats.distinctCount ??= values.length;
    if (rows !== null && values.length <= TOP_K - 1) {
      field.topValues = values
        .filter((x) => x.v !== null)
        .map((x) => ({ v: typeof x.v === 'number' ? x.v : coerce(String(x.v), lt), n: Math.round(x.f * rows) }))
        .sort((a, b) => b.n - a.n);
    }
    const first = values[0]?.v;
    const last = values[values.length - 1]?.v;
    if (first != null && last != null) field.range = { min: toIso(first, lt), max: toIso(last, lt) };
  } else {
    // Equi-height buckets are [lower, upper, cumulative frequency, distinct].
    const first = histogramValue(buckets[0]![0]);
    const last = histogramValue(buckets[buckets.length - 1]![1]);
    if (first !== null && last !== null) field.range = { min: toIso(first, lt), max: toIso(last, lt) };
    if (field.stats && field.stats.distinctCount === null) field.stats.distinctCount = buckets.reduce((s, b) => s + Number(b[3] ?? 0), 0);
  }
}
