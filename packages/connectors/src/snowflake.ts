import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import { scrubLiterals, type RawField } from '@ctx/policy';
import type { LogicalType } from '@ctx/protocol';
import { usageFromQueries } from './postgres.ts';
import {
  logicalTypeOf,
  type Connector,
  type DatasetRef,
  type ExtractOptions,
  type JoinEvidence,
  type JoinEvidenceInput,
  type RawDataset,
  type RawLineage,
  type RawSource,
  type RawUsage,
  type SqlValidation,
  type TestReport,
  CLIENT_TIMEOUT_GRACE_MS,
} from './types.ts';

// Snowflake connector over the SQL API v2 (plain HTTPS, no driver). Catalog
// metadata comes from each database's INFORMATION_SCHEMA and SHOW ... KEYS;
// lineage and usage from SNOWFLAKE.ACCOUNT_USAGE when granted; statistics from
// a bounded SAMPLE when the policy allows scanning.

export type SnowflakeAuth = { type: 'keypair'; privateKey: string; passphrase?: string | undefined } | { type: 'pat'; token: string };

export interface SnowflakeConfig {
  /** Account identifier, e.g. `myorg-myaccount` or `xy12345.eu-central-1`. */
  account: string;
  user: string;
  warehouse: string;
  role?: string | undefined;
  auth: SnowflakeAuth;
  sampleRows?: number | undefined;
  statementTimeoutMs?: number | undefined;
  /** Tests: override the API origin (default https://<account>.snowflakecomputing.com). */
  baseUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
}

type Row = Record<string, string | null>;

interface ResultSet {
  code?: string;
  message?: string;
  sqlState?: string;
  statementHandle?: string;
  resultSetMetaData?: { rowType?: Array<{ name: string }>; partitionInfo?: Array<{ rowCount?: number }> };
  data?: Array<Array<string | null>>;
}

export class SnowflakeError extends Error {
  readonly code: string;
  readonly sqlState: string | null;
  constructor(message: string, code: string, sqlState: string | null = null) {
    super(message);
    this.code = code;
    this.sqlState = sqlState;
  }
}

const TOP_K = 51;
const QUERY_TAG = 'metadata-collector';
// The shared account database and the sample share: skipped unless included by name.
const SYSTEM_DATABASES = new Set(['SNOWFLAKE', 'SNOWFLAKE_SAMPLE_DATA']);
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const qualified = (ns: string[], name: string) => [...ns, name].map(ident).join('.');
const lit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** Path segment match; an unquoted (lower-case) include segment also matches its upper-case form. */
function matches(path: string[], prefix: string[]): boolean {
  return prefix.every((seg, i) => path[i] === seg || path[i] === seg.toUpperCase());
}

function selected(path: string[], options: ExtractOptions): boolean {
  if (options.exclude?.some((p) => matches(path, p))) return false;
  return !options.include || options.include.length === 0 || options.include.some((p) => matches(path, p));
}

/** The account part of JWT claims: upper case, without region or cloud suffix. */
export function snowflakeJwtAccount(account: string): string {
  const a = account.replace(/\.snowflakecomputing\.com$/i, '').replace(/\.global$/i, '');
  return (a.includes('.') ? a.slice(0, a.indexOf('.')) : a).toUpperCase();
}

/** `SHA256:<base64 of the DER public key>`, as Snowflake shows in DESC USER (RSA_PUBLIC_KEY_FP). */
export function snowflakeKeyFingerprint(key: KeyObject): string {
  const der = createPublicKey(key).export({ type: 'spki', format: 'der' });
  return `SHA256:${createHash('sha256').update(der).digest('base64')}`;
}

export function snowflakeErrorClass(err: unknown): NonNullable<SqlValidation['errorClass']> {
  const e = err as { code?: string; sqlState?: string | null };
  const text = `${e?.code ?? ''} ${e?.sqlState ?? ''} ${err instanceof Error ? err.message : String(err)}`;
  if (/\b(000630|000604)\b|TIMEOUT|timed? ?out|canceled|cancelled/i.test(text)) return 'timeout';
  if (/\b001003\b|syntax error|\b42601\b/i.test(text)) return 'syntax';
  if (/\b003001\b|Insufficient privileges|\b390\d{3}\b|JWT|UNAUTHORIZED|FORBIDDEN|\b42501\b/i.test(text)) return 'permission';
  if (/\b(002003|000904|002043)\b|does not exist|invalid identifier|\b42S0[12]\b|\b42S22\b|\b02000\b/i.test(text)) return 'unknown_object';
  if (/\b(100038|002023|100035|100071)\b|is not recognized|type .* does not match|incompatible types|Invalid argument types|cannot be cast/i.test(text)) return 'type';
  return 'other';
}

/** Tables and columns of the TableScan operators in an `EXPLAIN USING TEXT` plan. */
export function referencedFromSnowflakePlan(plan: string): { datasets: string[]; fields: string[] } {
  const datasets = new Set<string>();
  const fields = new Set<string>();
  for (const m of plan.matchAll(/->\s*(?:TableScan|ExternalScan)\s+((?:"(?:[^"]|"")*"|[^\s".]+)(?:\.(?:"(?:[^"]|"")*"|[^\s".]+))*)\s+([^{\n]*)/g)) {
    const parts = [...m[1]!.matchAll(/"((?:[^"]|"")*)"|([^\s".]+)/g)].map((p) => p[1]?.replace(/""/g, '"') ?? p[2]!);
    const table = parts[parts.length - 1]!;
    datasets.add(parts.slice(-2).join('.'));
    for (const c of m[2]!.split(',')) {
      const col = c.trim().replace(/"/g, '');
      if (/^[\w$]+$/.test(col)) fields.add(`${table}.${col}`);
    }
  }
  return { datasets: [...datasets].sort(), fields: [...fields].sort() };
}

/**
 * Query text as Snowflake resolves it: unquoted identifiers upper-cased, quoted
 * ones as written, literals and comments dropped (only names are ever kept).
 * Bare table names are qualified with the session schema the query ran in.
 */
export function normalizeSnowflakeQuery(text: string, schema: string | null): string {
  const out = text
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^'\\]|\\.|'')*'|\$\$[\s\S]*?\$\$|"((?:[^"]|"")*)"|([A-Za-z_][\w$]*)/g, (m, quoted: string | undefined, word: string | undefined) =>
      quoted !== undefined ? quoted.replace(/""/g, '"') : word !== undefined ? word.toUpperCase() : "'?'",
    );
  return schema ? out.replace(/\b(FROM|JOIN)\s+([A-Za-z_][\w$]*)\b(?![.\w$])/g, (_m, kw: string, t: string) => `${kw} ${schema}.${t}`) : out;
}

function coerce(value: string, logical: string): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === 'true';
  return value;
}

/** ISO time from a formatted value or the API's `<epoch seconds>[.fraction][ <tz>]` form. */
function isoTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const epoch = /^(-?\d+(?:\.\d+)?)(?:\s+\d+)?$/.exec(value);
  const d = epoch ? new Date(Number(epoch[1]) * 1000) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// logicalTypeOf misses `number(p,0)`: its trailing \b cannot follow `)`.
export function snowflakeLogicalType(nativeType: string): LogicalType {
  return /^number\(\d+,\s*0\)$/i.test(nativeType) ? 'integer' : logicalTypeOf(nativeType);
}

function nativeTypeOf(c: Row): string {
  const t = (c['data_type'] ?? 'text').toLowerCase();
  if ((t === 'number' || t === 'decimal' || t === 'numeric') && c['numeric_precision'] != null) return `number(${c['numeric_precision']},${c['numeric_scale'] ?? 0})`;
  if (t === 'text') return c['character_maximum_length'] ? `varchar(${c['character_maximum_length']})` : 'varchar';
  return t;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SnowflakeConnector implements Connector {
  readonly kind = 'snowflake' as const;
  readonly dialect = 'snowflake' as const;
  private readonly config: SnowflakeConfig;
  private readonly origin: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sampleRows: number;
  private readonly key: KeyObject | null;
  private jwt: { value: string; expires: number } | null = null;

  constructor(config: SnowflakeConfig) {
    this.config = config;
    const account = config.account.trim().toLowerCase().replace(/\.snowflakecomputing\.com$/, '');
    this.origin = (config.baseUrl ?? `https://${account.replace(/_/g, '-')}.snowflakecomputing.com`).replace(/\/+$/, '');
    if (!/^https:\/\//.test(this.origin) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(this.origin)) throw new Error('Snowflake API origin must be https://');
    this.fetch = config.fetch ?? fetch;
    this.timeoutMs = config.statementTimeoutMs ?? 120_000;
    this.sampleRows = Math.min(Math.max(config.sampleRows ?? 100_000, 1_000), 1_000_000);
    if (config.auth.type === 'keypair') {
      // Keys pasted into env vars often carry literal "\n".
      const pem = config.auth.privateKey.replace(/\\n/g, '\n');
      this.key = createPrivateKey(config.auth.passphrase ? { key: pem, format: 'pem', passphrase: config.auth.passphrase } : { key: pem, format: 'pem' });
    } else {
      this.key = null;
    }
  }

  async close(): Promise<void> {}

  /** Key-pair JWT (RS256), reissued a few minutes before its one-hour limit. */
  private token(): { value: string; type: 'KEYPAIR_JWT' | 'PROGRAMMATIC_ACCESS_TOKEN' } {
    const auth = this.config.auth;
    if (auth.type === 'pat') return { value: auth.token, type: 'PROGRAMMATIC_ACCESS_TOKEN' };
    const now = Math.floor(Date.now() / 1000);
    if (this.jwt && this.jwt.expires > now + 300) return { value: this.jwt.value, type: 'KEYPAIR_JWT' };
    const sub = `${snowflakeJwtAccount(this.config.account)}.${this.config.user.toUpperCase()}`;
    const claims = { iss: `${sub}.${snowflakeKeyFingerprint(this.key!)}`, sub, iat: now, exp: now + 3540 };
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
    const value = `${unsigned}.${b64url(sign('sha256', Buffer.from(unsigned), this.key!))}`;
    this.jwt = { value, expires: claims.exp };
    return { value, type: 'KEYPAIR_JWT' };
  }

  /** One API call; retries throttling and transient server errors with backoff. */
  private async api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: ResultSet }> {
    for (let attempt = 0; ; attempt++) {
      const token = this.token();
      const res = await this.fetch(`${this.origin}${path}`, {
        method,
        // A request that gets no answer fails as a timeout instead of holding the collector.
        signal: AbortSignal.timeout(this.timeoutMs + CLIENT_TIMEOUT_GRACE_MS),
        headers: {
          authorization: `Bearer ${token.value}`,
          'x-snowflake-authorization-token-type': token.type,
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': `${QUERY_TAG}/1.0`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      const parsed = (() => {
        try {
          return JSON.parse(text) as ResultSet;
        } catch {
          return { message: text.slice(0, 500) } as ResultSet;
        }
      })();
      if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt < 4) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.status === 200 || res.status === 202) return { status: res.status, body: parsed };
      const code = parsed.code ?? (res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : res.status === 408 ? 'TIMEOUT' : `HTTP_${res.status}`);
      throw new SnowflakeError(parsed.message ?? `HTTP ${res.status}`, code, parsed.sqlState ?? null);
    }
  }

  /** Runs one statement and returns rows keyed by lower-case column name; polls while running and reads every partition. */
  async query(statement: string, timeoutMs = this.timeoutMs): Promise<Row[]> {
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    // Snowflake cancels the statement itself at `timeout`; the client deadline only guards a stuck poll.
    const deadline = Date.now() + timeoutMs + 30_000;
    const body = {
      statement,
      timeout: seconds,
      warehouse: this.config.warehouse,
      ...(this.config.role ? { role: this.config.role } : {}),
      parameters: { query_tag: QUERY_TAG, timezone: 'UTC', multi_statement_count: '1' },
    };
    // The request id makes a retried POST idempotent.
    let res = await this.api('POST', `/api/v2/statements?requestId=${randomUUID()}&retry=true`, body);
    let delay = 250;
    while (res.status === 202) {
      const handle = res.body.statementHandle;
      if (!handle) throw new SnowflakeError('no statement handle', 'PROTOCOL');
      if (Date.now() > deadline) {
        await this.api('POST', `/api/v2/statements/${encodeURIComponent(handle)}/cancel`).catch(() => undefined);
        throw new SnowflakeError('statement timed out', 'TIMEOUT');
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 5_000);
      res = await this.api('GET', `/api/v2/statements/${encodeURIComponent(handle)}`);
    }
    const rs = res.body;
    const cols = (rs.resultSetMetaData?.rowType ?? []).map((c) => c.name.toLowerCase());
    const rows: Row[] = [];
    const push = (data: ResultSet['data']) => {
      for (const r of data ?? []) rows.push(Object.fromEntries(cols.map((c, i) => [c, r[i] ?? null])));
    };
    push(rs.data);
    const partitions = rs.resultSetMetaData?.partitionInfo?.length ?? 1;
    for (let p = 1; p < partitions; p++) {
      const part = await this.api('GET', `/api/v2/statements/${encodeURIComponent(rs.statementHandle ?? '')}?partition=${p}`);
      push(part.body.data);
    }
    return rows;
  }

  async test(): Promise<TestReport> {
    const can = async (sql: string) => this.query(sql, 60_000).then(() => true, () => false);
    try {
      await this.query('SELECT CURRENT_USER() AS u', 60_000);
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: snowflakeErrorClass(err) };
    }
    const catalog = await can('SHOW DATABASES');
    const usage = await can('SELECT 1 FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY LIMIT 1');
    const lineage = await can('SELECT 1 FROM SNOWFLAKE.ACCOUNT_USAGE.ACCESS_HISTORY LIMIT 1');
    const missing: string[] = [];
    if (!catalog) missing.push('USAGE on the included databases and schemas, REFERENCES on their tables');
    if (!usage) missing.push('DATABASE ROLE SNOWFLAKE.GOVERNANCE_VIEWER (usage from QUERY_HISTORY)');
    if (!lineage) missing.push('DATABASE ROLE SNOWFLAKE.GOVERNANCE_VIEWER (lineage from ACCESS_HISTORY, Enterprise Edition)');
    missing.push('SELECT on included tables, for scan mode and join evidence (checked per table at snapshot time)');
    return { connected: true, features: { catalog, scan: catalog, usage: usage || lineage, explain: true }, missingGrants: missing };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const lines = [
      '-- Role and service user for the metadata collector (key-pair or programmatic access token).',
      'CREATE ROLE IF NOT EXISTS METADATA_COLLECTOR;',
      "CREATE USER IF NOT EXISTS METADATA_COLLECTOR TYPE = SERVICE DEFAULT_ROLE = METADATA_COLLECTOR DEFAULT_WAREHOUSE = :warehouse RSA_PUBLIC_KEY = ':public_key';",
      'GRANT ROLE METADATA_COLLECTOR TO USER METADATA_COLLECTOR;',
      '-- An XSMALL warehouse is enough; every statement carries a timeout.',
      'GRANT USAGE ON WAREHOUSE :warehouse TO ROLE METADATA_COLLECTOR;',
      'GRANT USAGE ON DATABASE :database TO ROLE METADATA_COLLECTOR;',
      'GRANT USAGE ON ALL SCHEMAS IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
      'GRANT USAGE ON FUTURE SCHEMAS IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
      '-- REFERENCES shows tables, columns and keys without access to rows.',
      'GRANT REFERENCES ON ALL TABLES IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
      'GRANT REFERENCES ON FUTURE TABLES IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
      'GRANT REFERENCES ON ALL VIEWS IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
      'GRANT REFERENCES ON FUTURE VIEWS IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
      '-- Optional: lineage (ACCESS_HISTORY, OBJECT_DEPENDENCIES) and usage (QUERY_HISTORY).',
      'GRANT DATABASE ROLE SNOWFLAKE.GOVERNANCE_VIEWER TO ROLE METADATA_COLLECTOR;',
      'GRANT DATABASE ROLE SNOWFLAKE.OBJECT_VIEWER TO ROLE METADATA_COLLECTOR;',
    ];
    if (mode === 'scan')
      lines.push(
        '-- Scan mode: aggregates over a bounded SAMPLE, join evidence.',
        'GRANT SELECT ON ALL TABLES IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
        'GRANT SELECT ON FUTURE TABLES IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
      );
    return lines.join('\n');
  }

  /** Database names from SHOW DATABASES, narrowed to the include list; the include list itself if SHOW fails. */
  private async databases(options: ExtractOptions): Promise<string[]> {
    const wanted = [...new Set((options.include ?? []).map((p) => p[0]).filter((d): d is string => !!d))];
    const rows = await this.query('SHOW DATABASES').catch((err) => {
      if (wanted.length) return null;
      throw err;
    });
    if (!rows) return wanted;
    return rows
      .filter((r) => !/^(APPLICATION|APPLICATION PACKAGE)$/i.test(r['kind'] ?? ''))
      .map((r) => r['name']!)
      .filter((name) => (wanted.length ? wanted.some((w) => w === name || w.toUpperCase() === name) : !SYSTEM_DATABASES.has(name)))
      .filter((name) => !options.exclude?.some((p) => p.length === 1 && matches([name], p)));
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const namespaces: RawSource['namespaces'] = [];
    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    const databases = await this.databases(options);
    for (const db of databases) {
      let schemata: Row[];
      try {
        schemata = await this.query(`SELECT SCHEMA_NAME, COMMENT FROM ${ident(db)}.INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME <> 'INFORMATION_SCHEMA' ORDER BY 1`);
      } catch {
        failedNamespaces.push([db]);
        continue;
      }
      const included = schemata.filter((s) => selected([db, s['schema_name']!], options));
      if (included.length === 0) continue;
      for (const s of included) namespaces.push({ path: [db, s['schema_name']!], comment: s['comment'] ?? null });
      datasets.push(...(await this.extractDatabase(db, included.map((s) => s['schema_name']!), options, failedNamespaces)));
    }
    return {
      namespaces,
      datasets,
      lineage: await this.lineage(datasets).catch(() => []),
      usage: await this.usage(datasets).catch(() => []),
      artifacts: [],
      failedNamespaces,
    };
  }

  private async catalogRows(db: string, schemas: string[]): Promise<{ tables: Row[]; columns: Row[] }> {
    const is = `${ident(db)}.INFORMATION_SCHEMA`;
    const where = `TABLE_SCHEMA IN (${schemas.map(lit).join(', ')})`;
    const tables = await this.query(
      `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, ROW_COUNT, COMMENT, TO_VARCHAR(LAST_ALTERED, 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM') AS LAST_ALTERED
       FROM ${is}.TABLES WHERE ${where} ORDER BY TABLE_SCHEMA, TABLE_NAME`,
    );
    const columns = await this.query(
      `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE, IS_NULLABLE, COMMENT
       FROM ${is}.COLUMNS WHERE ${where} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
    );
    return { tables, columns };
  }

  private async extractDatabase(db: string, schemas: string[], options: ExtractOptions, failed: string[][]): Promise<RawDataset[]> {
    // One INFORMATION_SCHEMA pass per database; a very large database can exceed what
    // INFORMATION_SCHEMA returns in one query, so fall back to one pass per schema.
    const perSchema = new Map<string, { tables: Row[]; columns: Row[] }>();
    try {
      const all = await this.catalogRows(db, schemas);
      for (const s of schemas) perSchema.set(s, { tables: all.tables.filter((t) => t['table_schema'] === s), columns: all.columns.filter((c) => c['table_schema'] === s) });
    } catch {
      for (const s of schemas) {
        try {
          perSchema.set(s, await this.catalogRows(db, [s]));
        } catch {
          failed.push([db, s]);
        }
      }
    }
    const out: RawDataset[] = [];
    for (const [schema, rows] of perSchema) {
      try {
        out.push(...(await this.extractSchema([db, schema], rows, options)));
      } catch {
        failed.push([db, schema]);
      }
    }
    return out;
  }

  private async extractSchema(ns: string[], rows: { tables: Row[]; columns: Row[] }, options: ExtractOptions): Promise<RawDataset[]> {
    if (rows.tables.length === 0) return [];
    // Snowflake keys are informational (not enforced except NOT NULL), but they are what the owners declared.
    const where = `IN SCHEMA ${qualified([ns[0]!], ns[1]!)}`;
    const [pks, uks, fks] = await Promise.all([
      this.query(`SHOW PRIMARY KEYS ${where}`).catch(() => [] as Row[]),
      this.query(`SHOW UNIQUE KEYS ${where}`).catch(() => [] as Row[]),
      this.query(`SHOW IMPORTED KEYS ${where}`).catch(() => [] as Row[]),
    ]);
    const bySeq = (a: Row, b: Row) => Number(a['key_sequence'] ?? 0) - Number(b['key_sequence'] ?? 0);
    const groups = (list: Row[], key: (r: Row) => string) => {
      const m = new Map<string, Row[]>();
      for (const r of list) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
      return [...m.values()].map((g) => g.sort(bySeq));
    };
    const pkGroups = groups(pks, (r) => `${r['table_name']}\u0001${r['constraint_name']}`);
    const ukGroups = groups(uks, (r) => `${r['table_name']}\u0001${r['constraint_name']}`);
    const fkGroups = groups(fks, (r) => `${r['fk_table_name']}\u0001${r['fk_name']}`);

    const datasets: RawDataset[] = [];
    for (const t of rows.tables) {
      const name = t['table_name']!;
      const type = (t['table_type'] ?? '').toUpperCase();
      const kind: RawDataset['kind'] = type === 'VIEW' ? 'view' : type === 'MATERIALIZED VIEW' ? 'materialized_view' : type === 'EXTERNAL TABLE' ? 'external' : type === 'EVENT TABLE' ? 'other' : 'table';
      // ROW_COUNT is kept in table metadata, exact for regular tables.
      const rowCount = t['row_count'] != null && kind !== 'view' ? Number(t['row_count']) : null;
      const ds: RawDataset = {
        namespace: ns,
        name,
        kind,
        rowCount,
        rowCountQuality: rowCount === null ? null : kind === 'table' || kind === 'materialized_view' ? 'exact' : 'estimated',
        comment: t['comment'] || null,
        freshnessAt: isoTime(t['last_altered']),
        keys: {
          primary: pkGroups.find((g) => g[0]!['table_name'] === name)?.map((r) => r['column_name']!) ?? [],
          unique: ukGroups.filter((g) => g[0]!['table_name'] === name).map((g) => g.map((r) => r['column_name']!)),
          foreign: fkGroups
            .filter((g) => g[0]!['fk_table_name'] === name)
            .map((g) => ({ fields: g.map((r) => r['fk_column_name']!), refNamespace: [g[0]!['pk_database_name']!, g[0]!['pk_schema_name']!], ref: g[0]!['pk_table_name']!, refFields: g.map((r) => r['pk_column_name']!) })),
        },
        fields: rows.columns
          .filter((c) => c['table_name'] === name)
          .map((c): RawField => {
            const nativeType = nativeTypeOf(c);
            return { name: c['column_name']!, ordinal: Number(c['ordinal_position'] ?? 0), nativeType, logicalType: snowflakeLogicalType(nativeType), nullable: c['is_nullable'] !== 'NO', comment: c['comment'] || null };
          }),
      };
      if (options.scanAllowed && (kind === 'table' || kind === 'materialized_view')) await this.scanDataset(ds).catch(() => undefined);
      datasets.push(ds);
    }
    return datasets;
  }

  /** Column statistics from a bounded SAMPLE; the row count comes from metadata. */
  private async scanDataset(ds: RawDataset): Promise<void> {
    const rows = ds.rowCount;
    if (rows === null || rows === 0 || ds.fields.length === 0) return;
    const table = qualified(ds.namespace, ds.name);
    const sampled = rows > this.sampleRows;
    const sample = sampled ? `(SELECT * FROM ${table} SAMPLE (${this.sampleRows} ROWS))` : table;
    const quality = sampled ? 'sampled' : 'exact';
    const comparable = (f: RawField) => !['json', 'binary', 'array', 'other'].includes(f.logicalType);
    const parts = ds.fields.flatMap((f, i) => {
      const c = ident(f.name);
      return [
        `COUNT_IF(${c} IS NULL) AS n${i}`,
        comparable(f) ? `APPROX_COUNT_DISTINCT(${c}) AS d${i}` : `NULL AS d${i}`,
        f.logicalType !== 'other' ? `AVG(LENGTH(TO_VARCHAR(${c}))) AS l${i}` : `NULL AS l${i}`,
        comparable(f) ? `TO_VARCHAR(MIN(${c})) AS lo${i}` : `NULL AS lo${i}`,
        comparable(f) ? `TO_VARCHAR(MAX(${c})) AS hi${i}` : `NULL AS hi${i}`,
      ];
    });
    const [agg] = await this.query(`SELECT COUNT(*) AS total, ${parts.join(', ')} FROM ${sample}`);
    if (!agg) return;
    const total = Number(agg['total'] ?? 0) || 1;
    for (const [i, f] of ds.fields.entries()) {
      const distinct = agg[`d${i}`] == null ? null : Number(agg[`d${i}`]);
      f.stats = { nullFraction: Number(agg[`n${i}`] ?? 0) / total, distinctCount: distinct, avgLength: agg[`l${i}`] == null ? null : Number(agg[`l${i}`]), quality: distinct !== null && quality === 'exact' ? 'estimated' : quality };
      f.rowCount = rows;
      const lo = agg[`lo${i}`];
      const hi = agg[`hi${i}`];
      if (lo != null && hi != null) f.range = { min: coerce(lo, f.logicalType) as string | number, max: coerce(hi, f.logicalType) as string | number };
      if (comparable(f) && distinct !== null && distinct <= TOP_K - 1) {
        const c = ident(f.name);
        const top = await this.query(`SELECT TO_VARCHAR(${c}) AS v, COUNT(*) AS n FROM ${sample} WHERE ${c} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_K}`);
        f.topValues = top.map((r) => ({ v: coerce(r['v']!, f.logicalType), n: Number(r['n']) }));
      }
    }
  }

  /**
   * Lineage over the last 30 days: table-to-table writes from ACCESS_HISTORY (with
   * column sources where the edition records them) and view dependencies from
   * OBJECT_DEPENDENCIES, limited to extracted datasets.
   */
  private async lineage(datasets: RawDataset[]): Promise<RawLineage[]> {
    if (datasets.length === 0) return [];
    const known = new Set(datasets.map((d) => [...d.namespace, d.name].join('.')));
    const ref = (full: string): DatasetRef => {
      const p = full.split('.');
      return { namespace: p.slice(0, -1), name: p[p.length - 1]! };
    };
    const since = 'h.QUERY_START_TIME >= DATEADD(day, -30, CURRENT_TIMESTAMP())';
    const edges = new Map<string, RawLineage>();
    const writes = await this.query(
      `SELECT DISTINCT s.value:"objectName"::STRING AS s, t.value:"objectName"::STRING AS t
       FROM SNOWFLAKE.ACCOUNT_USAGE.ACCESS_HISTORY h, LATERAL FLATTEN(input => h.BASE_OBJECTS_ACCESSED) s, LATERAL FLATTEN(input => h.OBJECTS_MODIFIED) t
       WHERE ${since} AND t.value:"objectDomain"::STRING = 'Table' AND s.value:"objectDomain"::STRING IN ('Table', 'View', 'Materialized view')
       LIMIT 20000`,
    ).catch(() => [] as Row[]);
    for (const r of writes) {
      if (!r['s'] || !r['t'] || r['s'] === r['t'] || !known.has(r['s']) || !known.has(r['t'])) continue;
      edges.set(`${r['s']}\u0001${r['t']}`, { from: ref(r['s']), to: ref(r['t']), via: 'query_log', fields: [] });
    }
    if (edges.size) {
      const cols = await this.query(
        `SELECT DISTINCT d.value:"objectName"::STRING AS s, d.value:"columnName"::STRING AS sc, t.value:"objectName"::STRING AS t, c.value:"columnName"::STRING AS tc
         FROM SNOWFLAKE.ACCOUNT_USAGE.ACCESS_HISTORY h, LATERAL FLATTEN(input => h.OBJECTS_MODIFIED) t,
              LATERAL FLATTEN(input => t.value:"columns") c, LATERAL FLATTEN(input => c.value:"directSources") d
         WHERE ${since} AND t.value:"objectDomain"::STRING = 'Table'
         LIMIT 50000`,
      ).catch(() => [] as Row[]);
      for (const r of cols) {
        const e = edges.get(`${r['s']}\u0001${r['t']}`);
        if (e && r['sc'] && r['tc'] && !e.fields.some((f) => f.from === r['sc'] && f.to === r['tc'])) e.fields.push({ from: r['sc'], to: r['tc'] });
      }
    }
    const deps = await this.query(
      `SELECT REFERENCED_DATABASE || '.' || REFERENCED_SCHEMA || '.' || REFERENCED_OBJECT_NAME AS s, REFERENCING_DATABASE || '.' || REFERENCING_SCHEMA || '.' || REFERENCING_OBJECT_NAME AS t
       FROM SNOWFLAKE.ACCOUNT_USAGE.OBJECT_DEPENDENCIES
       WHERE REFERENCING_OBJECT_DOMAIN IN ('VIEW', 'MATERIALIZED VIEW') AND REFERENCED_OBJECT_DOMAIN IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')`,
    ).catch(() => [] as Row[]);
    for (const r of deps) {
      if (!r['s'] || !r['t'] || r['s'] === r['t'] || !known.has(r['s']) || !known.has(r['t'])) continue;
      const key = `${r['s']}\u0001${r['t']}`;
      if (!edges.has(key)) edges.set(key, { from: ref(r['s']), to: ref(r['t']), via: 'view', fields: [] });
    }
    return [...edges.values()];
  }

  /**
   * Usage from the last 30 days of QUERY_HISTORY. Statement texts stay in memory;
   * only table, field and function names and counts are kept (no literals).
   */
  private async usage(datasets: RawDataset[]): Promise<RawUsage[]> {
    if (datasets.length === 0) return [];
    const rows = await this.query(
      `SELECT QUERY_TEXT AS q, DATABASE_NAME AS db, SCHEMA_NAME AS sch, COUNT(*) AS n FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY
       WHERE START_TIME >= DATEADD(day, -30, CURRENT_TIMESTAMP()) AND QUERY_TYPE = 'SELECT' AND EXECUTION_STATUS = 'SUCCESS' AND COALESCE(QUERY_TAG, '') <> ${lit(QUERY_TAG)}
       GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 5000`,
    );
    const known = new Set(datasets.map((d) => [...d.namespace, d.name].join('.')));
    const out: RawUsage[] = [];
    for (const db of [...new Set(datasets.map((d) => d.namespace[0]!))]) {
      const source = `(?<![\\w$.])${db.replace(/[^\w$]/g, '\\$&')}\\.`;
      const mentions = new RegExp(source);
      const prefix = new RegExp(source, 'g');
      const queries = rows
        .map((r) => ({ inDb: r['db'] === db, text: normalizeSnowflakeQuery(r['q'] ?? '', r['db'] === db ? (r['sch'] ?? null) : null), calls: Number(r['n'] ?? 1) }))
        .filter((q) => q.inDb || mentions.test(q.text))
        .map((q) => ({ text: q.text.replace(prefix, ''), calls: q.calls }));
      for (const u of usageFromQueries(db, queries)) if (known.has([...u.dataset.namespace, u.dataset.name].join('.'))) out.push(u);
    }
    return out;
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const l = qualified(input.left.dataset.namespace, input.left.dataset.name);
    const r = qualified(input.right.dataset.namespace, input.right.dataset.name);
    const tuple = (cols: string[], alias: string) => (cols.length === 1 ? `TO_VARCHAR(${alias}.${ident(cols[0]!)})` : `CONCAT_WS(CHR(1), ${cols.map((c) => `TO_VARCHAR(${alias}.${ident(c)})`).join(', ')})`);
    const notNull = (cols: string[], alias: string) => cols.map((c) => `${alias}.${ident(c)} IS NOT NULL`).join(' AND ');
    const n = Math.max(1, Math.min(Math.floor(input.sampleSize), 100_000));
    const seed = String(Math.floor(input.seed));
    const [res] = await this.query(
      `WITH l AS (SELECT DISTINCT ${tuple(input.left.fields, 'a')} AS k FROM ${l} a WHERE ${notNull(input.left.fields, 'a')}),
            ls AS (SELECT k FROM l ORDER BY MD5(k || '${seed}') LIMIT ${n}),
            rv AS (SELECT ${tuple(input.right.fields, 'b')} AS k FROM ${r} b WHERE ${notNull(input.right.fields, 'b')})
       SELECT (SELECT COUNT(*) FROM ls) AS total,
              (SELECT COUNT(*) FROM ls WHERE k IN (SELECT k FROM rv)) AS matched,
              (SELECT COUNT(DISTINCT k) FROM rv) AS r_distinct,
              (SELECT COUNT(*) FROM rv) AS r_rows,
              (SELECT COUNT(*) FROM l) AS l_distinct`,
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
    // One statement only; EXPLAIN compiles it and returns the plan without running it.
    if (body.includes(';')) return { status: 'fail', errorClass: 'syntax', message: 'one statement expected', referenced: { datasets: [], fields: [] } };
    try {
      const rows = await this.query(`EXPLAIN USING TEXT ${body}`, Math.min(timeoutMs, 60_000));
      const plan = rows.map((r) => Object.values(r).join('\n')).join('\n');
      return { status: 'pass', referenced: referencedFromSnowflakePlan(plan) };
    } catch (err) {
      return { status: 'fail', errorClass: snowflakeErrorClass(err), message: scrubLiterals(err instanceof Error ? err.message : String(err)), referenced: { datasets: [], fields: [] } };
    }
  }
}
