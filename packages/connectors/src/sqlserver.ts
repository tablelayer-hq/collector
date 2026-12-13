import sql from 'mssql';
import { scrubLiterals, type RawField } from '@ctx/policy';
import type { LogicalType } from '@ctx/protocol';
import { usageFromQueries } from './postgres.ts';
import { DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS, type Connector, type ExtractOptions, type JoinEvidence, type JoinEvidenceInput, type RawDataset, type RawSource, type RawUsage, type SourceTimeouts, type SqlValidation, type TestReport } from './types.ts';

// SQL Server connector (mssql over TDS; also Azure SQL Database, Azure SQL Managed
// Instance and Fabric SQL endpoints, which speak the same protocol). One database per
// source; namespace [database, schema]. Catalog mode reads the sys catalog views,
// which show only objects the login has some permission on (VIEW DEFINITION is
// enough). Scan mode runs aggregates over a bounded page sample and needs SELECT.
// Values read here stay in memory and reach the payload only through the redactor.

export type SqlServerAuth =
  | { type: 'sql'; user: string; password: string }
  | { type: 'entraServicePrincipal'; tenantId: string; clientId: string; clientSecret: string }
  | { type: 'entraToken'; token: string };

export interface SqlServerConfig extends SourceTimeouts {
  host: string;
  port?: number | undefined;
  database: string;
  auth: SqlServerAuth;
  /** TLS for the whole connection (TDS 7.4 `encrypt`). On by default. */
  encrypt?: boolean | undefined;
  /** Accept any server certificate. Off by default; `collector test` warns when on. */
  trustServerCertificate?: boolean | undefined;
}

type Row = Record<string, unknown>;

const TOP_K = 51; // one more than the payload limit, so "more than 50" is detectable
const SAMPLE_ROWS = 100_000;
const SYSTEM_SCHEMAS = ['sys', 'INFORMATION_SCHEMA', 'guest'];

/** A bracket-quoted identifier: `]` doubles inside. */
const ident = (s: string) => `[${s.replace(/]/g, ']]')}]`;
const qualified = (schema: string, table: string) => `${ident(schema)}.${ident(table)}`;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : Buffer.isBuffer(v) ? v.toString('utf8') : String(v));

/** mssql options for a source. Exported for tests: the secret never appears in errors. */
export function sqlServerOptions(config: SqlServerConfig): sql.config {
  const base: sql.config = {
    server: config.host,
    port: config.port ?? 1433,
    database: config.database,
    connectionTimeout: config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    // The client cancels a statement with a TDS attention when this passes; the server stops it.
    requestTimeout: config.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
    pool: { max: 2, min: 0, idleTimeoutMillis: 30_000 },
    options: {
      encrypt: config.encrypt ?? true,
      trustServerCertificate: config.trustServerCertificate ?? false,
      appName: 'metadata-collector',
      useUTC: true,
      enableArithAbort: true,
    },
  };
  const a = config.auth;
  if (a.type === 'sql') return { ...base, user: a.user, password: a.password };
  if (a.type === 'entraServicePrincipal') return { ...base, authentication: { type: 'azure-active-directory-service-principal-secret', options: { tenantId: a.tenantId, clientId: a.clientId, clientSecret: a.clientSecret } } };
  return { ...base, authentication: { type: 'azure-active-directory-access-token', options: { token: a.token } } };
}

export function sqlServerLogicalType(nativeType: string): LogicalType {
  const t = nativeType.toLowerCase();
  if (/^bit\b/.test(t)) return 'boolean';
  if (/^(tinyint|smallint|int|bigint)\b/.test(t)) return 'integer';
  if (/^(decimal|numeric|money|smallmoney|float|real)\b/.test(t)) return 'number';
  if (/^date$/.test(t)) return 'date';
  if (/^(datetime|datetime2|smalldatetime|datetimeoffset)\b/.test(t)) return 'timestamp';
  if (/^time\b/.test(t)) return 'time';
  if (/^uniqueidentifier\b/.test(t)) return 'uuid';
  if (/^json\b/.test(t)) return 'json';
  if (/^(binary|varbinary|image|rowversion|timestamp)\b/.test(t)) return 'binary';
  if (/^(char|varchar|nchar|nvarchar)\b/.test(t)) return 'string';
  // text, ntext, xml, sql_variant, hierarchyid, geography, geometry, vector, user types.
  return 'other';
}

/** The declared type as written in DDL, from sys.types and sys.columns. */
export function sqlServerNativeType(type: string, maxLength: number, precision: number, scale: number): string {
  const t = type.toLowerCase();
  if (['varchar', 'char', 'varbinary', 'binary'].includes(t)) return `${t}(${maxLength === -1 ? 'max' : maxLength})`;
  if (['nvarchar', 'nchar'].includes(t)) return `${t}(${maxLength === -1 ? 'max' : maxLength / 2})`;
  if (['decimal', 'numeric'].includes(t)) return `${t}(${precision},${scale})`;
  if (['datetime2', 'datetimeoffset', 'time'].includes(t)) return `${t}(${scale})`;
  return t;
}

const number = (err: unknown): number => {
  const e = err as { number?: number; originalError?: { number?: number; info?: { number?: number } } } | null;
  return e?.number ?? e?.originalError?.number ?? e?.originalError?.info?.number ?? 0;
};
const code = (err: unknown): string => {
  const e = err as { code?: string; originalError?: { code?: string } } | null;
  return e?.code ?? e?.originalError?.code ?? '';
};

export function sqlServerErrorClass(err: unknown): NonNullable<SqlValidation['errorClass']> {
  const n = number(err);
  if ([102, 105, 156, 170, 319, 1038, 4145].includes(n)) return 'syntax';
  if ([207, 208, 2812, 4104, 4121, 15151, 911].includes(n)) return 'unknown_object';
  if ([229, 230, 262, 297, 300, 916, 15247].includes(n)) return 'permission';
  if ([206, 241, 242, 245, 8114, 8115, 8116, 8117, 402, 403, 4145].includes(n)) return 'type';
  if (code(err) === 'ETIMEOUT' || n === 1222) return 'timeout';
  return 'other';
}

/**
 * Why a SQL Server connection failed: `auth` for a refused login (18456, 18452, 4060
 * cannot open the database, ELOGIN, Entra token errors), `network` when the host
 * cannot be reached, `timeout`, otherwise the statement error class.
 */
export function sqlServerSourceErrorClass(err: unknown): string {
  const n = number(err);
  const c = code(err);
  if ([18456, 18452, 18486, 18487, 18488, 4060, 40532, 33155].includes(n) || c === 'ELOGIN') return 'auth';
  if (['ESOCKET', 'EINSTLOOKUP', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(c)) return 'network';
  if (c === 'ETIMEOUT') return 'timeout';
  return sqlServerErrorClass(err);
}

/** Tables and columns the optimizer resolved, from a SHOWPLAN_XML document. */
export function referencedFromShowplan(xml: string): { datasets: string[]; fields: string[] } {
  const unq = (s: string) => s.replace(/^\[|\]$/g, '').replace(/]]/g, ']');
  const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
  const datasets = new Set<string>();
  const fields = new Set<string>();
  for (const m of xml.matchAll(/<Object\b[^>]*>/g)) {
    const schema = attr(m[0], 'Schema');
    const table = attr(m[0], 'Table');
    if (schema && table && !table.startsWith('[#')) datasets.add(`${unq(schema)}.${unq(table)}`);
  }
  for (const m of xml.matchAll(/<ColumnReference\b[^>]*>/g)) {
    const table = attr(m[0], 'Table');
    const column = attr(m[0], 'Column');
    if (table && column && attr(m[0], 'Schema')) fields.add(`${unq(table)}.${unq(column)}`);
  }
  return { datasets: [...datasets].sort(), fields: [...fields].sort() };
}

/** Statements in a showplan: one StmtSimple (or other Stmt*) element per statement. */
const statementCount = (xml: string) => (xml.match(/<Stmt(Simple|Cond|Cursor|Receive|UseDb)\b/g) ?? []).length;

/** The first keyword of a statement after comments and parentheses. */
export function leadingKeyword(text: string): string {
  const t = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim().replace(/^\(+/, '');
  return (/^[A-Za-z]+/.exec(t)?.[0] ?? '').toUpperCase();
}

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

/**
 * Query Store texts look like "SELECT c.[email] FROM [dbo].[orders] o JOIN ...".
 * Brackets go, three-part names lose the database, and unqualified tables get the
 * default schema, so the shared parser sees "schema.table".
 */
export function normaliseStatement(text: string, database: string, defaultSchema = 'dbo'): string {
  let q = text.replace(/\[((?:[^\]]|]])+)\]/g, (_m, n: string) => n.replace(/]]/g, ']')).replace(/\s*\.\s*/g, '.');
  q = q.replace(/\b([\w$]+)\.([\w$]+)\.([\w$]+)\b/g, (m, db: string, s: string, t: string) => (db.toLowerCase() === database.toLowerCase() ? `${s}.${t}` : m));
  q = q.replace(/\b(from|join)\s+(?![\w$#@]+\.)([A-Za-z_][\w$]*)/gi, (m, kw: string, t: string) => (/^(select|lateral)$/i.test(t) ? m : `${kw} ${defaultSchema}.${t}`));
  return q;
}

/** SQL text of a column value: ISO 8601 for dates and times, numbers as written. */
function rendered(c: string, f: RawField): string {
  if (f.logicalType === 'timestamp' || f.logicalType === 'date' || f.logicalType === 'time') return `CONVERT(nvarchar(40), ${c}, 126)`;
  if (f.logicalType === 'boolean') return `CAST(CAST(${c} AS int) AS nvarchar(1))`;
  return `CAST(${c} AS nvarchar(4000))`;
}

function coerce(value: string, logical: string): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === '1';
  return value;
}

/** datetime text without an offset is read as UTC (the collector's convention). */
function toIso(value: string | number | boolean, logical: string): string | number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (logical === 'timestamp' && typeof value === 'string') {
    const d = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return value;
}

export class SqlServerConnector implements Connector {
  readonly kind = 'sqlserver' as const;
  readonly dialect = 'sqlserver' as const;
  private readonly options: sql.config;
  private readonly database: string;
  private pool: Promise<sql.ConnectionPool> | null = null;
  /** One connection for SHOWPLAN, which is a session setting. */
  private planPool: Promise<sql.ConnectionPool> | null = null;

  constructor(config: SqlServerConfig) {
    this.options = sqlServerOptions(config);
    this.database = config.database;
  }

  private connect(): Promise<sql.ConnectionPool> {
    this.pool ??= new sql.ConnectionPool(this.options).connect().catch((err: unknown) => {
      this.pool = null;
      throw err;
    });
    return this.pool;
  }

  private async query<T extends Row = Row>(text: string, params: Record<string, string | number> = {}): Promise<T[]> {
    const req = (await this.connect()).request();
    for (const [k, v] of Object.entries(params)) req.input(k, typeof v === 'number' ? sql.BigInt : sql.NVarChar, v);
    const res = await req.query<T>(text);
    return res.recordset ?? [];
  }

  async close(): Promise<void> {
    const pools = [this.pool, this.planPool];
    this.pool = this.planPool = null;
    for (const p of pools) await p?.then((c) => c.close()).catch(() => undefined);
  }

  private transportWarnings(): string[] {
    const o = this.options.options ?? {};
    if (o.encrypt === false) return ['the connection is not encrypted (encrypt: false); credentials and metadata cross the network in plain'];
    if (o.trustServerCertificate) return ['TLS without certificate verification (trustServerCertificate: true); set it to false to verify the server'];
    return [];
  }

  async test(): Promise<TestReport> {
    try {
      await this.query('SELECT 1 AS ok');
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: sqlServerSourceErrorClass(err) };
    }
    const [perm] = await this.query(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM sys.tables t WHERE t.is_ms_shipped = 0 AND HAS_PERMS_BY_NAME(QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(t.name), 'OBJECT', 'SELECT') = 1) THEN 1 ELSE 0 END AS can_select,
              HAS_PERMS_BY_NAME(NULL, 'DATABASE', 'SHOWPLAN') AS can_plan`,
    );
    const usage = await this.query(`SELECT TOP (1) actual_state_desc AS s FROM sys.database_query_store_options`)
      .then(async (r) => str(r[0]?.['s']) !== 'OFF' && (await this.query('SELECT TOP (1) query_text_id FROM sys.query_store_query_text').then(() => true)))
      .catch(() => false);
    const select = Number(perm?.['can_select']) === 1;
    // SHOWPLAN also checks the permissions the statement would need, so validation needs SELECT too.
    const explain = Number(perm?.['can_plan']) === 1 && select;
    const missing: string[] = [];
    if (!select) missing.push('SELECT on included schemas (scan mode, join evidence, SQL validation)');
    if (!usage) missing.push('VIEW DATABASE PERFORMANCE STATE (VIEW DATABASE STATE before SQL Server 2022) and Query Store on (usage)');
    if (Number(perm?.['can_plan']) !== 1) missing.push('SHOWPLAN (SQL validation)');
    const warnings = this.transportWarnings();
    return { connected: true, features: { catalog: true, scan: select, usage, explain }, missingGrants: missing, ...(warnings.length ? { warnings } : {}) };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const lines = [
      '-- Login and user for the metadata collector, in the database the source names.',
      '-- Catalog mode reads the sys catalog views; VIEW DEFINITION shows the objects of a',
      '-- schema without reading rows. On Azure SQL Database create a contained user instead:',
      "--   CREATE USER metadata_collector WITH PASSWORD = :password;",
      'CREATE LOGIN metadata_collector WITH PASSWORD = :password;',
      'CREATE USER metadata_collector FOR LOGIN metadata_collector;',
      'GRANT VIEW DEFINITION ON SCHEMA:::schema TO metadata_collector;',
      '-- SQL validation compiles the plan of a SELECT and never runs it; SQL Server still',
      '-- checks SELECT on the tables it names, so validation also needs the scan-mode grant.',
      'GRANT SHOWPLAN TO metadata_collector;',
      '-- Optional: usage from Query Store (statement texts stay in the collector; only names leave).',
      '-- SQL Server 2022 and Azure SQL; use VIEW DATABASE STATE on earlier versions.',
      'GRANT VIEW DATABASE PERFORMANCE STATE TO metadata_collector;',
    ];
    if (mode === 'scan') lines.push('-- Scan mode and SQL validation: aggregates over a bounded sample, column statistics, join evidence.', 'GRANT SELECT ON SCHEMA:::schema TO metadata_collector;');
    return lines.join('\n');
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const [db] = await this.query<{ name: string }>('SELECT DB_NAME() AS name');
    const database = str(db?.name) ?? this.database;
    const schemas = await this.query<{ name: string; comment: string | null }>(
      `SELECT s.name, CAST(ep.value AS nvarchar(4000)) AS comment FROM sys.schemas s
       LEFT JOIN sys.extended_properties ep ON ep.class = 3 AND ep.major_id = s.schema_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
       WHERE EXISTS (SELECT 1 FROM sys.objects o WHERE o.schema_id = s.schema_id AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0)
       ORDER BY s.name`,
    );
    const included = schemas.filter((s) => !SYSTEM_SCHEMAS.includes(s.name) && selected([database, s.name], options));
    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    for (const s of included) {
      try {
        datasets.push(...(await this.extractSchema(database, s.name, options)));
      } catch {
        failedNamespaces.push([database, s.name]);
      }
    }
    return {
      namespaces: included.map((s) => ({ path: [database, s.name], comment: str(s.comment) })),
      datasets,
      lineage: [],
      usage: await this.usage(database, new Set(included.map((s) => s.name))).catch(() => []),
      artifacts: [],
      failedNamespaces,
    };
  }

  private async extractSchema(database: string, schema: string, options: ExtractOptions): Promise<RawDataset[]> {
    const p = { schema };
    const tables = await this.query(
      `SELECT o.object_id AS id, o.name, o.type, t.is_external AS is_external, CAST(ep.value AS nvarchar(4000)) AS comment,
              (SELECT SUM(pt.rows) FROM sys.partitions pt WHERE pt.object_id = o.object_id AND pt.index_id IN (0, 1)) AS rows_est
       FROM sys.objects o
       LEFT JOIN sys.tables t ON t.object_id = o.object_id
       LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
       WHERE o.schema_id = SCHEMA_ID(@schema) AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0
       ORDER BY o.name`,
      p,
    );
    if (tables.length === 0) return [];
    const columns = await this.query(
      `SELECT c.object_id AS id, c.name, c.column_id AS ord, ty.name AS type, c.max_length AS len, c.precision AS prec, c.scale,
              c.is_nullable AS nullable, c.is_computed AS computed, CAST(ep.value AS nvarchar(4000)) AS comment
       FROM sys.columns c
       JOIN sys.objects o ON o.object_id = c.object_id
       JOIN sys.types ty ON ty.user_type_id = c.user_type_id
       LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
       WHERE o.schema_id = SCHEMA_ID(@schema) AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0
       ORDER BY c.object_id, c.column_id`,
      p,
    );
    // Primary keys, unique constraints and unfiltered unique indexes.
    const keys = await this.query(
      `SELECT i.object_id AS id, i.index_id AS ix, i.is_primary_key AS pk, c.name AS col
       FROM sys.indexes i
       JOIN sys.objects o ON o.object_id = i.object_id
       JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE o.schema_id = SCHEMA_ID(@schema) AND i.is_unique = 1 AND i.has_filter = 0 AND i.is_disabled = 0 AND i.is_hypothetical = 0
       ORDER BY i.object_id, i.index_id, ic.key_ordinal`,
      p,
    );
    const foreign = await this.query(
      `SELECT fk.parent_object_id AS id, fk.object_id AS fk, pc.name AS col, SCHEMA_NAME(ro.schema_id) AS ref_schema, ro.name AS ref_table, rc.name AS ref_col
       FROM sys.foreign_keys fk
       JOIN sys.objects o ON o.object_id = fk.parent_object_id
       JOIN sys.objects ro ON ro.object_id = fk.referenced_object_id
       JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       WHERE o.schema_id = SCHEMA_ID(@schema) AND fk.is_disabled = 0
       ORDER BY fk.parent_object_id, fk.object_id, fkc.constraint_column_id`,
      p,
    );
    // Statistics histograms (the leading column of each statistic). Needs SELECT on the
    // column or ownership; without it catalog mode simply has no estimates.
    const histograms = await this.query(
      `SELECT s.object_id AS id, c.name AS col, h.step_number AS step, CONVERT(nvarchar(4000), h.range_high_key, 126) AS hi,
              h.equal_rows AS eq, h.range_rows AS rr, h.distinct_range_rows AS drr
       FROM sys.stats s
       JOIN sys.objects o ON o.object_id = s.object_id
       JOIN sys.stats_columns sc ON sc.object_id = s.object_id AND sc.stats_id = s.stats_id AND sc.stats_column_id = 1
       JOIN sys.columns c ON c.object_id = sc.object_id AND c.column_id = sc.column_id
       CROSS APPLY sys.dm_db_stats_histogram(s.object_id, s.stats_id) h
       WHERE o.schema_id = SCHEMA_ID(@schema) AND o.type = 'U' AND s.has_filter = 0
       ORDER BY s.object_id, c.name, s.stats_id, h.step_number`,
      p,
    ).catch(() => [] as Row[]);
    const histByCol = new Map<string, Row[]>();
    for (const h of histograms) {
      const k = `${String(h['id'])}\u0000${str(h['col'])}`;
      const list = histByCol.get(k) ?? [];
      // The first statistic per column wins; later ones on the same column repeat it.
      if (list.length && Number(h['step']) === 1) continue;
      list.push(h);
      histByCol.set(k, list);
    }

    const out: RawDataset[] = [];
    for (const t of tables) {
      const id = String(t['id']);
      const name = str(t['name'])!;
      const isView = str(t['type'])?.trim() === 'V';
      const rowsEst = isView || t['rows_est'] === null ? null : Number(t['rows_est']);
      const uniqueIx = new Map<string, { pk: boolean; cols: string[] }>();
      for (const k of keys.filter((k) => String(k['id']) === id)) {
        const ix = String(k['ix']);
        const e = uniqueIx.get(ix) ?? { pk: Boolean(k['pk']), cols: [] };
        e.cols.push(str(k['col'])!);
        uniqueIx.set(ix, e);
      }
      const fks = new Map<string, Row[]>();
      for (const f of foreign.filter((f) => String(f['id']) === id)) fks.set(String(f['fk']), [...(fks.get(String(f['fk'])) ?? []), f]);
      const primary = [...uniqueIx.values()].find((e) => e.pk)?.cols ?? [];
      const ds: RawDataset = {
        namespace: [database, schema],
        name,
        kind: isView ? 'view' : t['is_external'] ? 'external' : 'table',
        rowCount: rowsEst,
        rowCountQuality: rowsEst === null ? null : 'estimated',
        comment: str(t['comment']),
        freshnessAt: null,
        keys: {
          primary,
          unique: [...uniqueIx.values()].filter((e) => !e.pk).map((e) => e.cols).filter((cols, i, all) => all.findIndex((o) => o.join('\u0000') === cols.join('\u0000')) === i),
          foreign: [...fks.values()].map((g) => ({ fields: g.map((c) => str(c['col'])!), refNamespace: [database, str(g[0]!['ref_schema'])!], ref: str(g[0]!['ref_table'])!, refFields: g.map((c) => str(c['ref_col'])!) })),
        },
        fields: columns
          .filter((c) => String(c['id']) === id)
          .map((c): RawField => {
            const nativeType = sqlServerNativeType(str(c['type'])!, Number(c['len']), Number(c['prec']), Number(c['scale']));
            const logicalType = sqlServerLogicalType(nativeType);
            const colName = str(c['name'])!;
            const field: RawField = { name: colName, ordinal: Number(c['ord']), nativeType, logicalType, nullable: Boolean(c['nullable']), comment: str(c['comment']) || null };
            const hist = histByCol.get(`${id}\u0000${colName}`);
            if (hist?.length) applyHistogram(field, hist);
            return field;
          }),
      };
      const hasStats = ds.fields.some((f) => f.stats);
      if ((options.profile === 'scan' || !hasStats) && options.scanAllowed && !isView && ds.kind !== 'external') await this.scanDataset(ds).catch(() => undefined);
      out.push(ds);
    }
    return out;
  }

  /** Exact aggregates when the table is small; otherwise over a page sample of about SAMPLE_ROWS rows. */
  private async scanDataset(ds: RawDataset): Promise<void> {
    const table = qualified(ds.namespace[1]!, ds.name);
    if (ds.fields.length === 0) return;
    let rows = ds.rowCount ?? 0;
    let source = table;
    let quality: 'exact' | 'sampled' = 'exact';
    if (rows <= SAMPLE_ROWS * 2) {
      const [c] = await this.query(`SELECT COUNT_BIG(*) AS n FROM ${table}`);
      rows = Number(c?.['n'] ?? 0);
      ds.rowCount = rows;
      ds.rowCountQuality = 'exact';
    }
    if (rows > SAMPLE_ROWS) {
      // TABLESAMPLE picks whole pages, so it reads only those pages; REPEATABLE keeps the sample stable.
      const pct = Math.min(100, Math.max(0.01, ((SAMPLE_ROWS * 1.2) / rows) * 100)).toFixed(4);
      source = `(SELECT TOP (${SAMPLE_ROWS}) * FROM ${table} TABLESAMPLE SYSTEM (${pct} PERCENT) REPEATABLE (42)) AS s`;
      quality = 'sampled';
    }
    const comparable = (f: RawField) => ['integer', 'number', 'string', 'date', 'timestamp', 'time', 'boolean'].includes(f.logicalType);
    const parts = ds.fields.flatMap((f, i) => {
      const c = ident(f.name);
      const len = f.logicalType === 'binary' ? `DATALENGTH(${c})` : f.logicalType === 'other' ? 'NULL' : `LEN(${rendered(c, f)})`;
      const v = f.logicalType === 'boolean' ? `CAST(${c} AS int)` : c;
      return [
        `SUM(CASE WHEN ${c} IS NULL THEN 1 ELSE 0 END) AS n${i}`,
        comparable(f) ? `COUNT(DISTINCT ${v}) AS d${i}` : `NULL AS d${i}`,
        `AVG(CAST(${len} AS float)) AS l${i}`,
        comparable(f) ? `${rendered(`MIN(${v})`, f)} AS lo${i}` : `NULL AS lo${i}`,
        comparable(f) ? `${rendered(`MAX(${v})`, f)} AS hi${i}` : `NULL AS hi${i}`,
      ];
    });
    const [agg] = await this.query(`SELECT COUNT_BIG(*) AS total, ${parts.join(', ')} FROM ${source}`);
    if (!agg) return;
    const total = Number(agg['total'] ?? 0);
    for (const [i, f] of ds.fields.entries()) {
      const distinct = agg[`d${i}`] === null ? null : Number(agg[`d${i}`]);
      f.stats = { nullFraction: total ? Number(agg[`n${i}`] ?? 0) / total : 0, distinctCount: distinct, avgLength: agg[`l${i}`] === null ? null : Number(agg[`l${i}`]), quality };
      f.rowCount = total;
      const lo = str(agg[`lo${i}`]);
      const hi = str(agg[`hi${i}`]);
      f.range = lo !== null && hi !== null ? { min: toIso(coerce(lo, f.logicalType), f.logicalType), max: toIso(coerce(hi, f.logicalType), f.logicalType) } : null;
      if (comparable(f) && distinct !== null && distinct <= TOP_K - 1) {
        const c = ident(f.name);
        const v = rendered(c, f);
        const top = await this.query(`SELECT TOP (${TOP_K}) ${v} AS v, COUNT_BIG(*) AS n FROM ${source} WHERE ${c} IS NOT NULL GROUP BY ${v} ORDER BY n DESC, v`);
        f.topValues = top.map((r) => ({ v: coerce(str(r['v']) ?? '', f.logicalType), n: Number(r['n']) }));
      } else f.topValues = null;
    }
  }

  /** Usage from Query Store, last 30 days. Texts stay here: only names and counts leave. */
  private async usage(database: string, schemas: Set<string>): Promise<RawUsage[]> {
    const rows = await this.query(
      `SELECT qt.query_sql_text AS q, SUM(rs.count_executions) AS n
       FROM sys.query_store_query_text qt
       JOIN sys.query_store_query qq ON qq.query_text_id = qt.query_text_id
       JOIN sys.query_store_plan qp ON qp.query_id = qq.query_id
       JOIN sys.query_store_runtime_stats rs ON rs.plan_id = qp.plan_id
       WHERE rs.last_execution_time >= DATEADD(day, -30, SYSUTCDATETIME())
         AND (LTRIM(qt.query_sql_text) LIKE 'SELECT%' OR LTRIM(qt.query_sql_text) LIKE 'WITH%' OR LTRIM(qt.query_sql_text) LIKE '(@%')
       GROUP BY qt.query_sql_text`,
    );
    const ranked = rows.sort((a, b) => Number(b['n']) - Number(a['n'])).slice(0, 5000);
    // Parameterised texts start with their parameter list: "(@p0 int)SELECT ...".
    const text = (q: string) => normaliseStatement(q.replace(/^\s*\((@[^)]*)\)/, ''), database);
    return usageFromQueries(database, ranked.map((r) => ({ text: text(str(r['q'])!), calls: Number(r['n'] ?? 1) }))).filter((u) => schemas.has(u.dataset.namespace[1]!));
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const l = qualified(input.left.dataset.namespace[1]!, input.left.dataset.name);
    const r = qualified(input.right.dataset.namespace[1]!, input.right.dataset.name);
    const tuple = (cols: string[], alias: string) => (cols.length === 1 ? `CAST(${alias}.${ident(cols[0]!)} AS nvarchar(4000))` : `CONCAT_WS(CHAR(1), ${cols.map((c) => `CAST(${alias}.${ident(c)} AS nvarchar(4000))`).join(', ')})`);
    const notNull = (cols: string[], alias: string) => cols.map((c) => `${alias}.${ident(c)} IS NOT NULL`).join(' AND ');
    const n = Math.max(1, Math.min(Math.floor(input.sampleSize), 100_000));
    const [res] = await this.query(
      `WITH l AS (SELECT DISTINCT ${tuple(input.left.fields, 'a')} AS k FROM ${l} a WHERE ${notNull(input.left.fields, 'a')}),
            ls AS (SELECT TOP (${n}) k FROM l ORDER BY HASHBYTES('MD5', CONCAT(k, @seed))),
            rv AS (SELECT ${tuple(input.right.fields, 'b')} AS k FROM ${r} b WHERE ${notNull(input.right.fields, 'b')})
       SELECT (SELECT COUNT_BIG(*) FROM ls) AS total,
              (SELECT COUNT_BIG(*) FROM ls WHERE ls.k IN (SELECT k FROM rv)) AS matched,
              (SELECT COUNT_BIG(DISTINCT k) FROM rv) AS r_distinct,
              (SELECT COUNT_BIG(*) FROM rv) AS r_rows,
              (SELECT COUNT_BIG(*) FROM l) AS l_distinct`,
      { seed: String(Math.floor(input.seed)) },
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

  private plans(timeoutMs: number): Promise<sql.ConnectionPool> {
    this.planPool ??= new sql.ConnectionPool({ ...this.options, requestTimeout: timeoutMs, pool: { max: 1, min: 0, idleTimeoutMillis: 30_000 } }).connect().catch((err: unknown) => {
      this.planPool = null;
      throw err;
    });
    return this.planPool;
  }

  /**
   * Compiles the statement under SHOWPLAN_XML, which returns the plan and never runs
   * it. Only one SELECT (or WITH ... SELECT) is accepted: anything else fails before
   * it reaches the server.
   */
  async validateSql(text: string, timeoutMs: number): Promise<SqlValidation> {
    const none = { datasets: [], fields: [] };
    const statement = text.trim().replace(/;\s*$/, '');
    const kw = leadingKeyword(statement);
    if (kw !== 'SELECT' && kw !== 'WITH') return { status: 'fail', errorClass: 'permission', message: 'only a single SELECT statement is validated', referenced: none };
    try {
      const pool = await this.plans(Math.min(Math.floor(timeoutMs), 60_000));
      // SHOWPLAN is a session setting, so SET and statement must share one connection.
      // Plain pool requests may each take a different one (a reconnect) or interleave
      // with another validation's SET SHOWPLAN_XML OFF, and the statement would run.
      // A transaction holds one connection until it ends, and with a pool of one it
      // also makes validations wait for each other; nothing in it ever commits.
      const tx = new sql.Transaction(pool);
      await tx.begin();
      let stuck = false;
      try {
        await new sql.Request(tx).batch('SET SHOWPLAN_XML ON');
        try {
          const res = await new sql.Request(tx).batch(statement);
          const sets = (res.recordsets as unknown as Row[][]) ?? [];
          const xml = sets.flatMap((s) => s.map((r) => str(Object.values(r)[0]) ?? '')).join('\n');
          if (statementCount(xml) !== 1) return { status: 'fail', errorClass: 'syntax', message: 'more than one statement', referenced: none };
          if (/<StmtSimple\b[^>]*StatementType="(?!SELECT)/.test(xml)) return { status: 'fail', errorClass: 'permission', message: 'only a single SELECT statement is validated', referenced: none };
          return { status: 'pass', referenced: referencedFromShowplan(xml) };
        } finally {
          await new sql.Request(tx).batch('SET SHOWPLAN_XML OFF').catch(() => {
            stuck = true;
          });
        }
      } finally {
        await tx.rollback().catch(() => undefined);
        if (stuck) {
          // A connection left with SHOWPLAN on must not be reused.
          const p = this.planPool;
          this.planPool = null;
          await p?.then((c) => c.close()).catch(() => undefined);
        }
      }
    } catch (err) {
      return { status: 'fail', errorClass: sqlServerErrorClass(err), message: scrubLiterals(err instanceof Error ? err.message : String(err)), referenced: none };
    }
  }
}

/**
 * Estimates from a statistics histogram: every step is (range_high_key, equal_rows,
 * range_rows, distinct_range_rows). Steps with no range rows list every value, which
 * gives top values; a NULL step gives the null fraction.
 */
function applyHistogram(field: RawField, steps: Row[]): void {
  const lt = field.logicalType;
  const nulls = steps.filter((s) => s['hi'] === null).reduce((n, s) => n + Number(s['eq'] ?? 0), 0);
  const values = steps.filter((s) => s['hi'] !== null);
  const rows = steps.reduce((n, s) => n + Number(s['eq'] ?? 0) + Number(s['rr'] ?? 0), 0);
  if (rows === 0) return;
  const distinct = values.reduce((n, s) => n + (Number(s['eq'] ?? 0) > 0 ? 1 : 0) + Number(s['drr'] ?? 0), 0);
  field.stats = { nullFraction: nulls / rows, distinctCount: Math.round(distinct), avgLength: null, quality: 'estimated' };
  const first = str(values[0]?.['hi']);
  const last = str(values[values.length - 1]?.['hi']);
  if (first !== null && last !== null && !['json', 'binary', 'other', 'uuid'].includes(lt)) field.range = { min: toIso(coerce(first, lt), lt), max: toIso(coerce(last, lt), lt) };
  const complete = values.every((s) => Number(s['rr'] ?? 0) === 0);
  if (complete && values.length <= TOP_K - 1 && lt !== 'uuid') {
    field.topValues = values.map((s) => ({ v: coerce(str(s['hi'])!, lt), n: Math.round(Number(s['eq'] ?? 0)) })).sort((a, b) => b.n - a.n || String(a.v).localeCompare(String(b.v)));
  }
}
