import { randomUUID, sign } from 'node:crypto';
import { scrubLiterals, type RawField } from '@ctx/policy';
import type { LogicalType } from '@ctx/protocol';
import { usageFromQueries } from './postgres.ts';
import {
  logicalTypeOf,
  type Connector,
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

// BigQuery connector over the REST API v2 (plain HTTPS, no client library).
// Catalog metadata comes from INFORMATION_SCHEMA (region-qualified, falling back
// to per-dataset views) and __TABLES__; usage and lineage from JOBS_BY_PROJECT
// when granted; statistics from TABLESAMPLE SYSTEM when the policy allows
// scanning. Every query that reads table data or job history carries
// maximumBytesBilled, so a surprise never turns into a bill.

export type BigQueryAuth = { type: 'serviceAccount'; credentials: string } | { type: 'token'; accessToken: string };

export interface BigQueryConfig {
  projectId: string;
  /** Processing location, e.g. `EU` or `us-central1`. */
  location?: string | undefined;
  /** Service account key JSON (text), or a current access token. */
  auth: BigQueryAuth;
  sampleRows?: number | undefined;
  statementTimeoutMs?: number | undefined;
  /** Tests: override https://bigquery.googleapis.com and the token endpoint. */
  baseUrl?: string | undefined;
  tokenUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
}

type Row = Record<string, string | null>;

interface SchemaField {
  name: string;
  type: string;
  mode?: string;
  fields?: SchemaField[];
}

interface QueryResponse {
  jobComplete?: boolean;
  jobReference?: { projectId: string; jobId: string; location?: string };
  schema?: { fields?: SchemaField[] };
  rows?: Array<{ f: Array<{ v: unknown }> }>;
  pageToken?: string;
  totalBytesProcessed?: string;
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
}

export class BigQueryError extends Error {
  readonly reason: string;
  readonly status: number;
  constructor(message: string, reason: string, status = 0) {
    super(message);
    this.reason = reason;
    this.status = status;
  }
}

/** Read-only scopes: jobs.query and datasets.* accept cloud-platform.read-only. */
export const BIGQUERY_SCOPES = ['https://www.googleapis.com/auth/bigquery.readonly', 'https://www.googleapis.com/auth/cloud-platform.read-only'];
const GiB = 1024 ** 3;
/** Byte caps per query kind; a query over its cap fails instead of being billed. */
export const BIGQUERY_MAX_BYTES = { statistics: 1 * GiB, evidence: 10 * GiB, usage: 10 * GiB } as const;
const TOP_K = 51;
const JOB_LABEL = 'metadata-collector';
const ident = (s: string) => `\`${s.replace(/[`\\]/g, '\\$&')}\``;
const lit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

export function bigQueryLogicalType(nativeType: string): LogicalType {
  const t = nativeType.toLowerCase();
  if (/^float64\b/.test(t)) return 'number';
  if (/^(geography|interval|range)\b/.test(t)) return 'other';
  return logicalTypeOf(t);
}

export function bigQueryErrorClass(err: unknown): NonNullable<SqlValidation['errorClass']> {
  const e = err as { reason?: string; status?: number };
  const text = `${e?.reason ?? ''} ${err instanceof Error ? err.message : String(err)}`;
  if (/Syntax error|Unclosed|Unexpected (keyword|identifier|end of)/i.test(text)) return 'syntax';
  if (/^(accessDenied|unauthorized|forbidden|ACCESS_TOKEN_SCOPE_INSUFFICIENT)|Access Denied|Permission .* denied|does not have .*permission/i.test(text) || e?.status === 401) return 'permission';
  if (/^notFound|Not found:|Unrecognized name|not found inside|was not found|does not exist|Function not found/i.test(text)) return 'unknown_object';
  if (/No matching signature|Cannot coerce|cannot be compared|Could not cast|incompatible types|Invalid cast|has type .* which cannot/i.test(text)) return 'type';
  if (/^(timeout|stopped)|timed? ?out|exceeded the maximum.*time|Job execution was cancelled|deadline/i.test(text)) return 'timeout';
  return 'other';
}

/**
 * Tables referenced by a statement, from its FROM and JOIN clauses (CTE names
 * excluded). A dry run through jobs.query confirms they resolve but does not
 * list them, so the text is the source for the names.
 */
export function referencedFromBigQuerySql(sql: string, projectId: string): { datasets: string[]; fields: string[] } {
  const text = sql.replace(/--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''");
  const ctes = new Set([...text.matchAll(/(?:\bWITH(?:\s+RECURSIVE)?|,)\s*(\w+)\s+AS\s*\(/gi)].map((m) => m[1]!.toLowerCase()));
  const datasets = new Set<string>();
  for (const m of text.matchAll(/\b(?:FROM|JOIN)\s+((?:`[^`]+`|[\w-]+)(?:\.(?:`[^`]+`|[\w-]+))*)/gi)) {
    const parts = m[1]!.replace(/`/g, '').split('.');
    if (parts.length === 1 && ctes.has(parts[0]!.toLowerCase())) continue;
    if (parts.length === 3 && parts[0] !== projectId) datasets.add(parts.join('.'));
    else if (parts.length >= 2) datasets.add(parts.slice(-2).join('.'));
  }
  return { datasets: [...datasets].sort(), fields: [] };
}

function coerce(value: string, logical: string): string | number | boolean {
  if (logical === 'integer' || logical === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (logical === 'boolean') return value === 'true';
  return value;
}

/** A REST cell as text: TIMESTAMP (int64 microseconds) as ISO, nested values as JSON. */
function cell(v: unknown, field: SchemaField | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return JSON.stringify(v);
  if (field?.type === 'TIMESTAMP' && field.mode !== 'REPEATED' && /^-?\d+$/.test(v)) return new Date(Number(BigInt(v) / 1000n)).toISOString();
  return v;
}

/** BigQuery's literal form of a string option, e.g. `"Orders \"placed\""`. */
function optionString(v: string | null | undefined): string | null {
  if (!v) return null;
  if (/^"[\s\S]*"$/.test(v)) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

export class BigQueryConnector implements Connector {
  readonly kind = 'bigquery' as const;
  readonly dialect = 'bigquery' as const;
  private readonly config: BigQueryConfig;
  private readonly origin: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sampleRows: number;
  private readonly key: ServiceAccountKey | null;
  private token: { value: string; expires: number } | null = null;

  constructor(config: BigQueryConfig) {
    this.config = config;
    const local = (u: string) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
    this.origin = (config.baseUrl ?? 'https://bigquery.googleapis.com').replace(/\/+$/, '');
    if (!/^https:\/\//.test(this.origin) && !local(this.origin)) throw new Error('BigQuery API origin must be https://');
    if (config.tokenUrl && !/^https:\/\//.test(config.tokenUrl) && !local(config.tokenUrl)) throw new Error('BigQuery token URL must be https://');
    this.fetch = config.fetch ?? fetch;
    this.timeoutMs = config.statementTimeoutMs ?? 120_000;
    this.sampleRows = Math.min(Math.max(config.sampleRows ?? 100_000, 1_000), 1_000_000);
    if (config.auth.type === 'serviceAccount') {
      const key = JSON.parse(config.auth.credentials) as ServiceAccountKey;
      if (!key.client_email || !key.private_key) throw new Error('service account key needs client_email and private_key');
      if (key.token_uri && !config.tokenUrl && !/^https:\/\//.test(key.token_uri)) throw new Error('service account token_uri must be https://');
      this.key = key;
    } else {
      this.key = null;
    }
  }

  async close(): Promise<void> {}

  /** OAuth access token: given, or exchanged from a JWT signed with the service account key. */
  private async bearer(): Promise<string> {
    const auth = this.config.auth;
    if (auth.type === 'token') return auth.accessToken;
    if (this.token && this.token.expires > Date.now() + 120_000) return this.token.value;
    const key = this.key!;
    const aud = this.config.tokenUrl ?? key.token_uri ?? 'https://oauth2.googleapis.com/token';
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', ...(key.private_key_id ? { kid: key.private_key_id } : {}) };
    const claims = { iss: key.client_email, scope: BIGQUERY_SCOPES.join(' '), aud, iat: now, exp: now + 3600 };
    const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    const assertion = `${unsigned}.${b64url(sign('sha256', Buffer.from(unsigned), key.private_key.replace(/\\n/g, '\n')))}`;
    const res = await this.fetch(aud, {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeoutMs + CLIENT_TIMEOUT_GRACE_MS),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string; error_description?: string };
      throw new BigQueryError(`token request failed (${res.status}${err.error ? `: ${err.error}` : ''})`, 'unauthorized', 401);
    }
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    this.token = { value: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }

  /** One REST call; retries rate limits and transient backend errors with backoff. */
  private async api<T>(path: string, init: { method?: string; body?: unknown; query?: Record<string, string | undefined> } = {}): Promise<T> {
    const qs = new URLSearchParams(Object.entries(init.query ?? {}).filter((e): e is [string, string] => e[1] !== undefined)).toString();
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetch(`${this.origin}/bigquery/v2${path}${qs ? `?${qs}` : ''}`, {
        method: init.method ?? 'GET',
        // A request that gets no answer fails as a timeout instead of holding the collector.
        signal: AbortSignal.timeout(this.timeoutMs + CLIENT_TIMEOUT_GRACE_MS),
        headers: { authorization: `Bearer ${await this.bearer()}`, 'content-type': 'application/json', accept: 'application/json' },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      const text = await res.text();
      if (res.ok) return JSON.parse(text) as T;
      const err = (() => {
        try {
          return (JSON.parse(text) as { error?: { message?: string; status?: string; errors?: Array<{ reason?: string; message?: string }> } }).error ?? {};
        } catch {
          return { message: text.slice(0, 500) };
        }
      })();
      const reason = err.errors?.[0]?.reason ?? err.status ?? (res.status === 401 ? 'unauthorized' : res.status === 403 ? 'forbidden' : `HTTP_${res.status}`);
      if ((res.status === 429 || res.status >= 500 || /^(rateLimitExceeded|backendError)$/.test(reason)) && attempt < 4) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new BigQueryError(err.message ?? `HTTP ${res.status}`, reason, res.status);
    }
  }

  /**
   * Runs one GoogleSQL query with jobs.query and returns rows as objects; waits on
   * getQueryResults until the job completes and follows page tokens.
   */
  async query(sql: string, opts: { location?: string | undefined; timeoutMs?: number; maxBytesBilled?: number; dryRun?: boolean } = {}): Promise<Row[]> {
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const deadline = Date.now() + timeoutMs + 30_000;
    const location = opts.location ?? this.config.location;
    const project = encodeURIComponent(this.config.projectId);
    let res = await this.api<QueryResponse>(`/projects/${project}/queries`, {
      method: 'POST',
      body: {
        query: sql,
        useLegacySql: false,
        ...(location ? { location } : {}),
        // jobTimeoutMs makes BigQuery cancel the job itself.
        timeoutMs: Math.min(timeoutMs, 10_000),
        jobTimeoutMs: String(timeoutMs),
        maxResults: 10_000,
        formatOptions: { useInt64Timestamp: true },
        labels: { source: JOB_LABEL },
        requestId: randomUUID(),
        ...(opts.maxBytesBilled ? { maximumBytesBilled: String(opts.maxBytesBilled) } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
      },
    });
    if (opts.dryRun) return [];
    const ref = res.jobReference;
    const results = (pageToken?: string) =>
      this.api<QueryResponse>(`/projects/${project}/queries/${encodeURIComponent(ref!.jobId)}`, {
        query: { location: ref!.location ?? location, timeoutMs: '10000', maxResults: '10000', 'formatOptions.useInt64Timestamp': 'true', pageToken },
      });
    while (res.jobComplete === false) {
      if (!ref) throw new BigQueryError('no job reference', 'protocol');
      if (Date.now() > deadline) throw new BigQueryError('query timed out', 'timeout');
      // getQueryResults itself waits up to timeoutMs for completion.
      res = await results();
    }
    const fields = res.schema?.fields ?? [];
    const rows: Row[] = [];
    for (;;) {
      for (const r of res.rows ?? []) rows.push(Object.fromEntries(fields.map((f, i) => [f.name.toLowerCase(), cell(r.f[i]?.v, f)])));
      if (!res.pageToken || !ref) break;
      res = await results(res.pageToken);
    }
    return rows;
  }

  private async listDatasets(): Promise<Array<{ id: string; location: string }>> {
    const out: Array<{ id: string; location: string }> = [];
    let pageToken: string | undefined;
    do {
      const page = await this.api<{ datasets?: Array<{ datasetReference: { datasetId: string }; location?: string }>; nextPageToken?: string }>(`/projects/${encodeURIComponent(this.config.projectId)}/datasets`, {
        query: { maxResults: '1000', pageToken },
      });
      for (const d of page.datasets ?? []) out.push({ id: d.datasetReference.datasetId, location: d.location ?? this.config.location ?? 'US' });
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  private region(location: string): string {
    return `${ident(this.config.projectId)}.${ident(`region-${location.toLowerCase()}`)}.INFORMATION_SCHEMA`;
  }

  async test(): Promise<TestReport> {
    let datasets: Array<{ id: string; location: string }>;
    try {
      datasets = await this.listDatasets();
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: bigQueryErrorClass(err) };
    }
    const location = this.config.location ?? datasets[0]?.location ?? 'US';
    const can = async (sql: string, maxBytesBilled?: number) => this.query(sql, { location, timeoutMs: 60_000, ...(maxBytesBilled ? { maxBytesBilled } : {}) }).then(() => true, () => false);
    const explain = await this.query('SELECT 1', { location, dryRun: true, timeoutMs: 60_000 }).then(() => true, () => false);
    const jobs = await can('SELECT 1 AS x');
    const catalog = jobs && (datasets.length === 0 || (await can(`SELECT 1 FROM ${ident(this.config.projectId)}.${ident(datasets[0]!.id)}.INFORMATION_SCHEMA.TABLES LIMIT 1`)));
    const usage = jobs && (await can(`SELECT 1 FROM ${this.region(location)}.JOBS_BY_PROJECT WHERE creation_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR) LIMIT 1`, BIGQUERY_MAX_BYTES.usage));
    const missing: string[] = [];
    if (!jobs) missing.push('roles/bigquery.jobUser on the project (runs INFORMATION_SCHEMA queries)');
    if (!catalog) missing.push('roles/bigquery.metadataViewer on the project or the included datasets');
    if (!usage) missing.push('roles/bigquery.resourceViewer on the project (usage and lineage from JOBS_BY_PROJECT)');
    missing.push('roles/bigquery.dataViewer on included datasets, for scan mode and join evidence (checked per table at snapshot time)');
    return { connected: true, features: { catalog, scan: catalog, usage, explain }, missingGrants: missing };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    const gib = (n: number) => `${n / GiB} GiB`;
    const bind = (role: string) => `gcloud projects add-iam-policy-binding :project --member=serviceAccount::service_account --role=${role}`;
    const lines = [
      '# Service account for the metadata collector. OAuth scopes requested: bigquery.readonly, cloud-platform.read-only.',
      'gcloud iam service-accounts create metadata-collector --project=:project',
      '# Runs INFORMATION_SCHEMA queries and dry runs (validation never executes SQL).',
      bind('roles/bigquery.jobUser'),
      '# Tables, columns, keys and descriptions. Can be granted per dataset instead.',
      bind('roles/bigquery.metadataViewer'),
      '# Optional: usage and lineage from INFORMATION_SCHEMA.JOBS_BY_PROJECT.',
      bind('roles/bigquery.resourceViewer'),
    ];
    if (mode === 'scan')
      lines.push(
        '# Scan mode: aggregates over TABLESAMPLE SYSTEM, join evidence. Can be granted per dataset instead.',
        bind('roles/bigquery.dataViewer'),
      );
    lines.push(
      `# Bytes billed are capped per query with maximumBytesBilled: statistics ${gib(BIGQUERY_MAX_BYTES.statistics)}, join evidence ${gib(BIGQUERY_MAX_BYTES.evidence)}, job history ${gib(BIGQUERY_MAX_BYTES.usage)}.`,
      '# A query over its cap fails without charge and the statistic is skipped. Jobs carry the label source=metadata-collector.',
    );
    return lines.join('\n');
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const project = this.config.projectId;
    const all = await this.listDatasets();
    const included = all.filter((d) => selected([project, d.id], options));
    const namespaces: RawSource['namespaces'] = [];
    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    const byLocation = new Map<string, string[]>();
    for (const d of included) byLocation.set(d.location, [...(byLocation.get(d.location) ?? []), d.id]);
    for (const [location, ids] of byLocation) {
      // Region views read every dataset of a location in one query; they need project-level
      // metadata access, so fall back to each dataset's own views.
      const region = await this.catalogRows(this.region(location), ids, location).catch(() => null);
      for (const id of ids) {
        try {
          const description = await this.api<{ description?: string }>(`/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(id)}`).then(
            (d) => d.description ?? null,
            () => null,
          );
          const rows = region ? pick(region, id) : await this.catalogRows(`${ident(project)}.${ident(id)}.INFORMATION_SCHEMA`, [id], location);
          namespaces.push({ path: [project, id], comment: description });
          datasets.push(...(await this.extractDataset(id, location, rows, options)));
        } catch {
          failedNamespaces.push([project, id]);
        }
      }
    }
    return {
      namespaces,
      datasets,
      lineage: await this.lineage(datasets, [...byLocation.keys()]).catch(() => []),
      usage: await this.usage(datasets, [...byLocation.keys()]).catch(() => []),
      artifacts: [],
      failedNamespaces,
    };
  }

  private async catalogRows(is: string, ids: string[], location: string): Promise<CatalogRows> {
    const where = `table_schema IN (${ids.map(lit).join(', ')})`;
    const q = (sql: string) => this.query(sql, { location });
    const [tables, columns, paths, options] = await Promise.all([
      q(`SELECT table_schema, table_name, table_type FROM ${is}.TABLES WHERE ${where} ORDER BY table_schema, table_name`),
      q(`SELECT table_schema, table_name, column_name, ordinal_position, is_nullable, data_type FROM ${is}.COLUMNS WHERE ${where} ORDER BY table_schema, table_name, ordinal_position`),
      q(`SELECT table_schema, table_name, column_name, field_path, data_type, description FROM ${is}.COLUMN_FIELD_PATHS WHERE ${where}`),
      q(`SELECT table_schema, table_name, option_value FROM ${is}.TABLE_OPTIONS WHERE ${where} AND option_name = 'description'`),
    ]);
    return { tables, columns, paths, options };
  }

  private async extractDataset(id: string, location: string, rows: CatalogRows, options: ExtractOptions): Promise<RawDataset[]> {
    if (rows.tables.length === 0) return [];
    const project = this.config.projectId;
    const ns = [project, id];
    const dsIs = `${ident(project)}.${ident(id)}.INFORMATION_SCHEMA`;
    // PRIMARY KEY and FOREIGN KEY are not enforced in BigQuery, but they are what the owners declared.
    const [keyCols, refCols] = await Promise.all([
      this.query(
        `SELECT k.table_name, k.constraint_name, tc.constraint_type, k.column_name, k.ordinal_position, k.position_in_unique_constraint
         FROM ${dsIs}.TABLE_CONSTRAINTS tc JOIN ${dsIs}.KEY_COLUMN_USAGE k ON k.constraint_name = tc.constraint_name AND k.table_name = tc.table_name
         WHERE tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY') ORDER BY k.table_name, k.constraint_name, k.ordinal_position`,
        { location },
      ).catch(() => [] as Row[]),
      this.query(`SELECT constraint_name, table_schema, table_name, column_name FROM ${dsIs}.CONSTRAINT_COLUMN_USAGE`, { location }).catch(() => [] as Row[]),
    ]);
    // Row counts and modification times are kept in table metadata; __TABLES__ reads them without a scan.
    const meta = await this.query(`SELECT table_id, row_count, last_modified_time, type FROM ${ident(project)}.${ident(id)}.__TABLES__`, { location }).catch(() => null);
    const metaFor = async (name: string): Promise<{ rows: number | null; modified: string | null }> => {
      const m = meta?.find((r) => r['table_id'] === name);
      if (m) return { rows: m['row_count'] == null ? null : Number(m['row_count']), modified: m['last_modified_time'] ?? null };
      if (meta) return { rows: null, modified: null };
      const t = await this.api<{ numRows?: string; lastModifiedTime?: string }>(
        `/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(id)}/tables/${encodeURIComponent(name)}`,
        { query: { selectedFields: 'numRows,lastModifiedTime' } },
      ).catch(() => ({}) as { numRows?: string; lastModifiedTime?: string });
      return { rows: t.numRows == null ? null : Number(t.numRows), modified: t.lastModifiedTime ?? null };
    };

    const pkOf = (table: string) => keyCols.filter((k) => k['table_name'] === table && k['constraint_type'] === 'PRIMARY KEY').map((k) => k['column_name']!);
    const fkOf = (table: string) => {
      const groups = new Map<string, Row[]>();
      for (const k of keyCols.filter((x) => x['table_name'] === table && x['constraint_type'] === 'FOREIGN KEY')) groups.set(k['constraint_name']!, [...(groups.get(k['constraint_name']!) ?? []), k]);
      return [...groups].flatMap(([name, cols]) => {
        const target = refCols.filter((r) => r['constraint_name'] === name);
        if (target.length === 0) return [];
        const refTable = target[0]!['table_name']!;
        const refSchema = target[0]!['table_schema'] ?? id;
        // position_in_unique_constraint points into the referenced primary key, when it is known.
        const refPk = refSchema === id ? pkOf(refTable) : [];
        const refFields = cols.map((c, i) => {
          const pos = Number(c['position_in_unique_constraint'] ?? 0);
          return (pos && refPk[pos - 1]) || target[Math.min(i, target.length - 1)]!['column_name']!;
        });
        return [{ fields: cols.map((c) => c['column_name']!), refNamespace: [project, refSchema], ref: refTable, refFields }];
      });
    };

    const datasets: RawDataset[] = [];
    for (const t of rows.tables.filter((x) => x['table_schema'] === id)) {
      const name = t['table_name']!;
      const type = (t['table_type'] ?? '').toUpperCase();
      const kind: RawDataset['kind'] = type === 'VIEW' ? 'view' : type === 'MATERIALIZED VIEW' ? 'materialized_view' : type === 'EXTERNAL' ? 'external' : type === 'SNAPSHOT' ? 'other' : 'table';
      const m = kind === 'view' ? { rows: null, modified: null } : await metaFor(name);
      const inTable = (r: Row) => r['table_schema'] === id && r['table_name'] === name;
      const descriptions = new Map(rows.paths.filter(inTable).map((p) => [p['field_path']!, p['description'] || null]));
      const fields: RawField[] = rows.columns.filter(inTable).map((c) => {
        const nativeType = (c['data_type'] ?? 'string').toLowerCase();
        return { name: c['column_name']!, ordinal: Number(c['ordinal_position'] ?? 0), nativeType, logicalType: bigQueryLogicalType(nativeType), nullable: c['is_nullable'] !== 'NO', comment: descriptions.get(c['column_name']!) ?? null };
      });
      // Nested STRUCT fields as dotted paths after the top-level columns.
      let ordinal = fields.reduce((n, f) => Math.max(n, f.ordinal), 0);
      for (const p of rows.paths.filter((r) => inTable(r) && r['field_path'] !== r['column_name']).slice(0, 1000)) {
        const nativeType = (p['data_type'] ?? 'string').toLowerCase();
        fields.push({ name: p['field_path']!, ordinal: ++ordinal, nativeType, logicalType: bigQueryLogicalType(nativeType), nullable: true, comment: p['description'] || null });
      }
      const ds: RawDataset = {
        namespace: ns,
        name,
        kind,
        rowCount: m.rows,
        rowCountQuality: m.rows === null ? null : 'exact',
        comment: optionString(rows.options.find(inTable)?.['option_value']),
        freshnessAt: m.modified && /^\d+$/.test(m.modified) ? new Date(Number(m.modified)).toISOString() : null,
        keys: { primary: pkOf(name), unique: [], foreign: fkOf(name) },
        fields,
      };
      if (options.scanAllowed && (kind === 'table' || kind === 'materialized_view')) await this.scanDataset(ds, location).catch(() => undefined);
      datasets.push(ds);
    }
    return datasets;
  }

  /** Column statistics over TABLESAMPLE SYSTEM, capped at sampleRows rows and BIGQUERY_MAX_BYTES.statistics. */
  private async scanDataset(ds: RawDataset, location: string): Promise<void> {
    const rows = ds.rowCount;
    const top = ds.fields.filter((f) => !f.name.includes('.'));
    if (rows === null || rows === 0 || top.length === 0) return;
    const table = [ds.namespace[0]!, ds.namespace[1]!, ds.name].map(ident).join('.');
    const sampled = rows > this.sampleRows;
    // SYSTEM sampling reads (and bills) only the sampled blocks; LIMIT bounds the rows.
    const percent = Math.min(100, Math.max(0.001, Math.ceil(((this.sampleRows * 1.2) / rows) * 100_000) / 1000));
    const sample = sampled ? `(SELECT ${top.map((f) => ident(f.name)).join(', ')} FROM ${table} TABLESAMPLE SYSTEM (${percent} PERCENT) LIMIT ${this.sampleRows})` : table;
    const quality = sampled ? 'sampled' : 'exact';
    const opts = { location, maxBytesBilled: BIGQUERY_MAX_BYTES.statistics };
    const comparable = (f: RawField) => !['json', 'binary', 'array', 'other'].includes(f.logicalType);
    const length = (f: RawField, c: string) => (f.logicalType === 'string' || f.logicalType === 'binary' ? `LENGTH(${c})` : `LENGTH(TO_JSON_STRING(${c}))`);
    const parts = top.flatMap((f, i) => {
      const c = ident(f.name);
      return [
        `COUNTIF(${c} IS NULL) AS n${i}`,
        comparable(f) ? `APPROX_COUNT_DISTINCT(${c}) AS d${i}` : `NULL AS d${i}`,
        `AVG(${length(f, c)}) AS l${i}`,
        comparable(f) ? `CAST(MIN(${c}) AS STRING) AS lo${i}` : `NULL AS lo${i}`,
        comparable(f) ? `CAST(MAX(${c}) AS STRING) AS hi${i}` : `NULL AS hi${i}`,
      ];
    });
    const [agg] = await this.query(`SELECT COUNT(*) AS total, ${parts.join(', ')} FROM ${sample}`, opts);
    if (!agg) return;
    const total = Number(agg['total'] ?? 0) || 1;
    for (const [i, f] of top.entries()) {
      const distinct = agg[`d${i}`] == null ? null : Number(agg[`d${i}`]);
      f.stats = { nullFraction: Number(agg[`n${i}`] ?? 0) / total, distinctCount: distinct, avgLength: agg[`l${i}`] == null ? null : Number(agg[`l${i}`]), quality: distinct !== null && quality === 'exact' ? 'estimated' : quality };
      f.rowCount = rows;
      const lo = agg[`lo${i}`];
      const hi = agg[`hi${i}`];
      if (lo != null && hi != null) f.range = { min: coerce(lo, f.logicalType) as string | number, max: coerce(hi, f.logicalType) as string | number };
      if (comparable(f) && distinct !== null && distinct <= TOP_K - 1) {
        const c = ident(f.name);
        const values = await this.query(`SELECT CAST(${c} AS STRING) AS v, COUNT(*) AS n FROM ${sample} WHERE ${c} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${TOP_K}`, opts);
        f.topValues = values.map((r) => ({ v: coerce(r['v']!, f.logicalType), n: Number(r['n']) }));
      }
    }
  }

  private jobsWhere(statementTypes: string[]): string {
    return `j.creation_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY) AND j.job_type = 'QUERY' AND j.state = 'DONE' AND j.error_result IS NULL
      AND j.statement_type IN (${statementTypes.map(lit).join(', ')})
      AND NOT EXISTS (SELECT 1 FROM UNNEST(j.labels) l WHERE l.key = 'source' AND l.value = ${lit(JOB_LABEL)})`;
  }

  /** Table-to-table lineage from the last 30 days of writing jobs (referenced tables into the destination). */
  private async lineage(datasets: RawDataset[], locations: string[]): Promise<RawLineage[]> {
    if (datasets.length === 0) return [];
    const project = this.config.projectId;
    const known = new Set(datasets.map((d) => `${d.namespace[1]}.${d.name}`));
    const edges = new Map<string, RawLineage>();
    for (const location of locations) {
      const rows = await this.query(
        `SELECT DISTINCT rt.dataset_id AS sd, rt.table_id AS st, j.destination_table.dataset_id AS td, j.destination_table.table_id AS tt
         FROM ${this.region(location)}.JOBS_BY_PROJECT j, UNNEST(j.referenced_tables) rt
         WHERE ${this.jobsWhere(['INSERT', 'MERGE', 'UPDATE', 'CREATE_TABLE_AS_SELECT'])} AND rt.project_id = ${lit(project)} AND j.destination_table.project_id = ${lit(project)}`,
        { location, maxBytesBilled: BIGQUERY_MAX_BYTES.usage },
      ).catch(() => [] as Row[]);
      for (const r of rows) {
        const s = `${r['sd']}.${r['st']}`;
        const t = `${r['td']}.${r['tt']}`;
        if (s === t || !known.has(s) || !known.has(t)) continue;
        edges.set(`${s}\u0001${t}`, { from: { namespace: [project, r['sd']!], name: r['st']! }, to: { namespace: [project, r['td']!], name: r['tt']! }, via: 'query_log', fields: [] });
      }
    }
    return [...edges.values()];
  }

  /**
   * Usage from the last 30 days of JOBS_BY_PROJECT: query counts from
   * referenced_tables, joins and aggregates from the query text through
   * usageFromQueries. Texts stay in memory; only names and counts are kept.
   */
  private async usage(datasets: RawDataset[], locations: string[]): Promise<RawUsage[]> {
    if (datasets.length === 0) return [];
    const project = this.config.projectId;
    const key = (dataset: string, table: string) => `${dataset}.${table}`;
    const known = new Set(datasets.map((d) => key(d.namespace[1]!, d.name)));
    const counts = new Map<string, number>();
    const texts: Array<{ text: string; calls: number }> = [];
    const prefix = new RegExp(`(?<![\\w.-])${project.replace(/[^\w]/g, '\\$&')}\\.`, 'g');
    for (const location of locations) {
      const opts = { location, maxBytesBilled: BIGQUERY_MAX_BYTES.usage };
      const refs = await this.query(
        `SELECT rt.dataset_id AS d, rt.table_id AS t, COUNT(*) AS n FROM ${this.region(location)}.JOBS_BY_PROJECT j, UNNEST(j.referenced_tables) rt
         WHERE ${this.jobsWhere(['SELECT'])} AND rt.project_id = ${lit(project)} GROUP BY 1, 2`,
        opts,
      );
      for (const r of refs) counts.set(key(r['d']!, r['t']!), (counts.get(key(r['d']!, r['t']!)) ?? 0) + Number(r['n'] ?? 0));
      const queries = await this.query(
        `SELECT j.query AS q, COUNT(*) AS n FROM ${this.region(location)}.JOBS_BY_PROJECT j WHERE ${this.jobsWhere(['SELECT'])} GROUP BY 1 ORDER BY 2 DESC LIMIT 5000`,
        opts,
      ).catch(() => [] as Row[]);
      for (const r of queries) {
        const text = (r['q'] ?? '')
          .replace(/--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
          .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "'?'")
          .replace(/`/g, '')
          .replace(prefix, '');
        texts.push({ text, calls: Number(r['n'] ?? 1) });
      }
    }
    const out = new Map<string, RawUsage>();
    for (const u of usageFromQueries(project, texts)) {
      const k = key(u.dataset.namespace[1]!, u.dataset.name);
      if (known.has(k)) out.set(k, u);
    }
    // referenced_tables is exact (views resolved, no parsing), so it sets the query count.
    for (const [k, n] of counts) {
      if (!known.has(k)) continue;
      const u = out.get(k);
      if (u) u.queries30d = n;
      else {
        const [dataset, ...table] = k.split('.');
        out.set(k, { dataset: { namespace: [project, dataset!], name: table.join('.') }, queries30d: n, fieldsUsed: {}, joins: [], aggregates: [] });
      }
    }
    return [...out.values()];
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const table = (d: { namespace: string[]; name: string }) => [...d.namespace, d.name].map(ident).join('.');
    const l = table(input.left.dataset);
    const r = table(input.right.dataset);
    const tuple = (cols: string[], alias: string) =>
      cols.length === 1 ? `CAST(${alias}.${ident(cols[0]!)} AS STRING)` : `ARRAY_TO_STRING([${cols.map((c) => `CAST(${alias}.${ident(c)} AS STRING)`).join(', ')}], '\\x01')`;
    const notNull = (cols: string[], alias: string) => cols.map((c) => `${alias}.${ident(c)} IS NOT NULL`).join(' AND ');
    const n = Math.max(1, Math.min(Math.floor(input.sampleSize), 100_000));
    const seed = String(Math.floor(input.seed));
    const location = await this.api<{ location?: string }>(`/projects/${encodeURIComponent(input.left.dataset.namespace[0] ?? this.config.projectId)}/datasets/${encodeURIComponent(input.left.dataset.namespace[1] ?? '')}`).then(
      (d) => d.location,
      () => undefined,
    );
    const [res] = await this.query(
      `WITH l AS (SELECT DISTINCT ${tuple(input.left.fields, 'a')} AS k FROM ${l} a WHERE ${notNull(input.left.fields, 'a')}),
            ls AS (SELECT k FROM l ORDER BY FARM_FINGERPRINT(CONCAT(k, '${seed}')) LIMIT ${n}),
            rv AS (SELECT ${tuple(input.right.fields, 'b')} AS k FROM ${r} b WHERE ${notNull(input.right.fields, 'b')})
       SELECT (SELECT COUNT(*) FROM ls) AS total,
              (SELECT COUNT(*) FROM ls WHERE k IN (SELECT k FROM rv)) AS matched,
              (SELECT COUNT(DISTINCT k) FROM rv) AS r_distinct,
              (SELECT COUNT(*) FROM rv) AS r_rows,
              (SELECT COUNT(*) FROM l) AS l_distinct`,
      { location, maxBytesBilled: BIGQUERY_MAX_BYTES.evidence },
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
    // One statement only; a dry run compiles it and resolves every table without executing.
    if (body.includes(';')) return { status: 'fail', errorClass: 'syntax', message: 'one statement expected', referenced: { datasets: [], fields: [] } };
    try {
      await this.query(body, { dryRun: true, timeoutMs: Math.min(timeoutMs, 60_000) });
      return { status: 'pass', referenced: referencedFromBigQuerySql(body, this.config.projectId) };
    } catch (err) {
      return { status: 'fail', errorClass: bigQueryErrorClass(err), message: scrubLiterals(err instanceof Error ? err.message : String(err)), referenced: { datasets: [], fields: [] } };
    }
  }
}

interface CatalogRows {
  tables: Row[];
  columns: Row[];
  paths: Row[];
  options: Row[];
}

function pick(rows: CatalogRows, id: string): CatalogRows {
  const mine = (r: Row) => r['table_schema'] === id;
  return { tables: rows.tables.filter(mine), columns: rows.columns.filter(mine), paths: rows.paths.filter(mine), options: rows.options.filter(mine) };
}
