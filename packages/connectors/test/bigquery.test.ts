import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BIGQUERY_MAX_BYTES, BIGQUERY_SCOPES, BigQueryConnector, bigQueryErrorClass, referencedFromBigQuerySql } from '../src/index.ts';

// BigQuery through a fake REST API v2: a JWT-bearer token exchange, paged
// datasets.list, jobs.query answered by pattern with one job that is not
// complete on the first response, paged getQueryResults, dry runs and errors in
// Google's error format. No real project is involved.

type Answer = { cols: Array<string | [string, string]>; rows: Array<Array<string | null>> } | { error: string; reason: string; status?: number };

interface Log {
  queries: Array<Record<string, unknown> & { query: string }>;
  auth: string[];
  tokenForms: URLSearchParams[];
  polls: Array<URLSearchParams>;
  pages: number;
}

const newLog = (): Log => ({ queries: [], auth: [], tokenForms: [], polls: [], pages: 0 });
const BASE = 'http://127.0.0.1:9';

function fakeBigQuery(answer: (sql: string) => Answer, log: Log, opts: { incomplete?: RegExp } = {}): typeof fetch {
  const jobs = new Map<string, Answer>();
  let n = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const schema = (a: Extract<Answer, { cols: unknown }>) => ({ fields: a.cols.map((c) => (Array.isArray(c) ? { name: c[0], type: c[1] } : { name: c, type: 'STRING' })) });
  const result = (jobId: string, a: Answer, pageToken: string | null) => {
    if ('error' in a) return json({ error: { code: a.status ?? 400, message: a.error, status: 'INVALID_ARGUMENT', errors: [{ reason: a.reason, message: a.error }] } }, a.status ?? 400);
    const rows = a.rows.map((r) => ({ f: r.map((v) => ({ v })) }));
    // Results longer than two rows come in two pages.
    const page = pageToken ? rows.slice(2) : rows.slice(0, 2);
    return json({ kind: 'bigquery#queryResponse', jobComplete: true, jobReference: { projectId: 'acme-prod', jobId, location: 'EU' }, schema: schema(a), totalRows: String(rows.length), rows: page, ...(!pageToken && rows.length > 2 ? { pageToken: 'p2' } : {}) });
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/token') {
      const form = new URLSearchParams(String(init?.body));
      log.tokenForms.push(form);
      return json({ access_token: 'ya29.sa-token', expires_in: 3599, token_type: 'Bearer' });
    }
    log.auth.push(new Headers(init?.headers).get('authorization') ?? '');
    const p = url.pathname.replace(/^\/bigquery\/v2/, '');
    if (p === '/projects/acme-prod/datasets') {
      if (!url.searchParams.get('pageToken')) return json({ datasets: [{ datasetReference: { projectId: 'acme-prod', datasetId: 'shop' }, location: 'EU' }], nextPageToken: 'n2' });
      return json({ datasets: [{ datasetReference: { projectId: 'acme-prod', datasetId: 'logs' }, location: 'US' }] });
    }
    const ds = /^\/projects\/acme-prod\/datasets\/(\w+)$/.exec(p);
    if (ds) return json({ datasetReference: { datasetId: ds[1] }, location: 'EU', ...(ds[1] === 'shop' ? { description: 'Shop data' } : {}) });
    if (p === '/projects/acme-prod/queries' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Log['queries'][number];
      log.queries.push(body);
      const a = answer(body.query);
      if (body['dryRun']) return 'error' in a ? result('dry', a, null) : json({ kind: 'bigquery#queryResponse', jobComplete: true, totalBytesProcessed: '1024', jobReference: { projectId: 'acme-prod', location: 'EU' }, schema: { fields: [] } });
      const jobId = `job_${++n}`;
      jobs.set(jobId, a);
      if (opts.incomplete?.test(body.query)) return json({ kind: 'bigquery#queryResponse', jobComplete: false, jobReference: { projectId: 'acme-prod', jobId, location: 'EU' } });
      return result(jobId, a, null);
    }
    const poll = /^\/projects\/acme-prod\/queries\/(\w+)$/.exec(p);
    if (poll) {
      const token = url.searchParams.get('pageToken');
      if (token) log.pages++;
      else log.polls.push(url.searchParams);
      return result(poll[1]!, jobs.get(poll[1]!)!, token);
    }
    return json({ error: { code: 404, message: `Not found: ${p}`, errors: [{ reason: 'notFound' }] } }, 404);
  }) as typeof fetch;
}

const modified = Date.parse('2026-12-01T10:00:00.000Z');

function shop(sql: string): Answer {
  if (/^SELECT 1/.test(sql)) return { cols: ['x'], rows: [['1']] };
  if (/`acme-prod`\.`region-eu`\.INFORMATION_SCHEMA\.TABLES WHERE table_schema IN \('shop'\)/.test(sql))
    return { cols: ['table_schema', 'table_name', 'table_type'], rows: [['shop', 'customers', 'BASE TABLE'], ['shop', 'orders', 'BASE TABLE'], ['shop', 'orders_v', 'VIEW']] };
  if (/region-eu`\.INFORMATION_SCHEMA\.COLUMNS WHERE/.test(sql))
    return {
      cols: ['table_schema', 'table_name', 'column_name', 'ordinal_position', 'is_nullable', 'data_type'],
      rows: [
        ['shop', 'customers', 'customer_id', '1', 'NO', 'INT64'],
        ['shop', 'customers', 'segment', '2', 'YES', 'STRING'],
        ['shop', 'customers', 'address', '3', 'YES', 'STRUCT<city STRING, zip STRING>'],
        ['shop', 'orders', 'order_id', '1', 'NO', 'INT64'],
        ['shop', 'orders', 'customer_id', '2', 'YES', 'INT64'],
        ['shop', 'orders', 'amount', '3', 'YES', 'NUMERIC(12, 2)'],
        ['shop', 'orders', 'status', '4', 'YES', 'STRING'],
        ['shop', 'orders', 'score', '5', 'YES', 'FLOAT64'],
        ['shop', 'orders_v', 'order_id', '1', 'YES', 'INT64'],
      ],
    };
  if (/region-eu`\.INFORMATION_SCHEMA\.COLUMN_FIELD_PATHS/.test(sql))
    return {
      cols: ['table_schema', 'table_name', 'column_name', 'field_path', 'data_type', 'description'],
      rows: [
        ['shop', 'customers', 'segment', 'segment', 'STRING', 'Sales segment'],
        ['shop', 'customers', 'address', 'address', 'STRUCT<city STRING, zip STRING>', null],
        ['shop', 'customers', 'address', 'address.city', 'STRING', 'City'],
        ['shop', 'customers', 'address', 'address.zip', 'STRING', null],
      ],
    };
  if (/region-eu`\.INFORMATION_SCHEMA\.TABLE_OPTIONS/.test(sql)) return { cols: ['table_schema', 'table_name', 'option_value'], rows: [['shop', 'customers', '"One row per \\"customer\\""']] };
  if (/`shop`\.INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/.test(sql))
    return {
      cols: ['table_name', 'constraint_name', 'constraint_type', 'column_name', 'ordinal_position', 'position_in_unique_constraint'],
      rows: [
        ['customers', 'customers.pk$', 'PRIMARY KEY', 'customer_id', '1', null],
        ['orders', 'orders.pk$', 'PRIMARY KEY', 'order_id', '1', null],
        ['orders', 'fk_customer', 'FOREIGN KEY', 'customer_id', '1', '1'],
      ],
    };
  if (/`shop`\.INFORMATION_SCHEMA\.CONSTRAINT_COLUMN_USAGE/.test(sql))
    return { cols: ['constraint_name', 'table_schema', 'table_name', 'column_name'], rows: [['customers.pk$', 'shop', 'customers', 'customer_id'], ['fk_customer', 'shop', 'customers', 'customer_id']] };
  if (/`shop`\.__TABLES__/.test(sql))
    return { cols: ['table_id', 'row_count', 'last_modified_time', 'type'], rows: [['customers', '40', String(modified), '1'], ['orders', '250000', String(modified + 86_400_000), '1'], ['orders_v', '0', String(modified), '2']] };
  if (/^SELECT COUNT\(\*\) AS total, /.test(sql)) {
    const orders = /`orders`/.test(sql);
    const k = orders ? 5 : 3;
    const cols = ['total', ...Array.from({ length: k }, (_, i) => [`n${i}`, `d${i}`, `l${i}`, `lo${i}`, `hi${i}`]).flat()];
    const row = orders
      ? ['1000', '0', '1000', '6', '1', '9999', '10', '900', '3', '1', '40', '0', '800', '5', '1.00', '99.00', '0', '3', '7', 'cancelled', 'shipped', '0', '1000', '4', '0.1', '0.9']
      : ['40', '0', '40', '2', '1', '40', '0', '3', '6', 'enterprise', 'smb', '1', null, '30', null, null];
    return { cols, rows: [row] };
  }
  if (/GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 51/.test(sql)) return { cols: ['v', ['n', 'INTEGER']], rows: [['completed', '700'], ['shipped', '200'], ['cancelled', '100']] };
  if (/JOBS_BY_PROJECT j, UNNEST\(j\.referenced_tables\) rt\s+WHERE[\s\S]*'INSERT'/.test(sql)) return { cols: ['sd', 'st', 'td', 'tt'], rows: [['shop', 'orders', 'shop', 'customers'], ['raw', 'x', 'shop', 'orders']] };
  if (/JOBS_BY_PROJECT j, UNNEST/.test(sql)) return { cols: ['d', 't', 'n'], rows: [['shop', 'orders', '20'], ['shop', 'customers', '5'], ['logs', 'hits', '9']] };
  if (/SELECT j\.query AS q/.test(sql))
    return { cols: ['q', 'n'], rows: [["SELECT SUM(o.amount) FROM `acme-prod.shop.orders` o JOIN `acme-prod`.shop.customers c ON o.customer_id = c.customer_id WHERE o.status = 'secret-literal'", '12']] };
  return { error: `Not found: unexpected ${sql.slice(0, 60)}`, reason: 'notFound', status: 404 };
}

function serviceAccount() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const credentials = JSON.stringify({ type: 'service_account', project_id: 'acme-prod', private_key_id: 'kid-1', private_key: privateKey, client_email: 'collector@acme-prod.iam.gserviceaccount.com', token_uri: 'https://oauth2.googleapis.com/token' });
  return { credentials, publicKey };
}

describe('BigQuery connector', () => {
  it('exchanges a service-account JWT for an access token', async () => {
    const { credentials, publicKey } = serviceAccount();
    const log = newLog();
    const c = new BigQueryConnector({ projectId: 'acme-prod', location: 'EU', auth: { type: 'serviceAccount', credentials }, baseUrl: BASE, tokenUrl: `${BASE}/token`, fetch: fakeBigQuery(shop, log) });
    expect(await c.query('SELECT 1 AS x')).toEqual([{ x: '1' }]);
    await c.query('SELECT 1 AS x');
    expect(log.tokenForms).toHaveLength(1); // cached until it nears expiry
    const form = log.tokenForms[0]!;
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [head, payload, sig] = form.get('assertion')!.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' });
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, string | number>;
    expect(claims).toMatchObject({ iss: 'collector@acme-prod.iam.gserviceaccount.com', aud: `${BASE}/token`, scope: BIGQUERY_SCOPES.join(' ') });
    expect(claims['scope']).toBe('https://www.googleapis.com/auth/bigquery.readonly https://www.googleapis.com/auth/cloud-platform.read-only');
    expect(Number(claims['exp']) - Number(claims['iat'])).toBe(3600);
    expect(verify('sha256', Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
    expect(log.auth.every((a) => a === 'Bearer ya29.sa-token')).toBe(true);
    expect(log.queries[0]).toMatchObject({ query: 'SELECT 1 AS x', useLegacySql: false, location: 'EU', formatOptions: { useInt64Timestamp: true } });
  });

  it('extracts datasets, columns, nested fields, keys, row counts, sampled statistics, lineage and usage', async () => {
    const log = newLog();
    const c = new BigQueryConnector({ projectId: 'acme-prod', auth: { type: 'token', accessToken: 'ya29.given' }, sampleRows: 1000, baseUrl: BASE, fetch: fakeBigQuery(shop, log, { incomplete: /region-eu`\.INFORMATION_SCHEMA\.TABLES/ }) });
    const raw = await c.extract({ profile: 'scan', scanAllowed: true, exclude: [['acme-prod', 'logs']] });
    expect(log.auth.every((a) => a === 'Bearer ya29.given')).toBe(true);
    expect(log.tokenForms).toHaveLength(0);
    expect(raw.namespaces).toEqual([{ path: ['acme-prod', 'shop'], comment: 'Shop data' }]);
    expect(raw.failedNamespaces).toEqual([]);
    expect(log.queries.some((q) => /`logs`|region-us/.test(q.query))).toBe(false);
    // The incomplete TABLES job is polled with its location; COLUMNS (9 rows) arrives in two pages.
    expect(log.polls.length).toBeGreaterThan(0);
    expect(log.polls[0]!.get('location')).toBe('EU');
    expect(log.pages).toBeGreaterThan(0);
    expect(raw.datasets.map((d) => [d.name, d.kind, d.rowCount, d.rowCountQuality, d.freshnessAt])).toEqual([
      ['customers', 'table', 40, 'exact', '2026-12-01T10:00:00.000Z'],
      ['orders', 'table', 250000, 'exact', '2026-12-02T10:00:00.000Z'],
      ['orders_v', 'view', null, null, null],
    ]);
    const customers = raw.datasets[0]!;
    expect(customers.comment).toBe('One row per "customer"');
    expect(customers.keys).toEqual({ primary: ['customer_id'], unique: [], foreign: [] });
    expect(customers.fields.map((f) => [f.name, f.ordinal, f.logicalType, f.comment])).toEqual([
      ['customer_id', 1, 'integer', null],
      ['segment', 2, 'string', 'Sales segment'],
      ['address', 3, 'json', null],
      ['address.city', 4, 'string', 'City'],
      ['address.zip', 5, 'string', null],
    ]);
    const orders = raw.datasets[1]!;
    expect(orders.keys).toEqual({ primary: ['order_id'], unique: [], foreign: [{ fields: ['customer_id'], refNamespace: ['acme-prod', 'shop'], ref: 'customers', refFields: ['customer_id'] }] });
    expect(orders.fields.map((f) => [f.name, f.nativeType, f.logicalType])).toEqual([
      ['order_id', 'int64', 'integer'],
      ['customer_id', 'int64', 'integer'],
      ['amount', 'numeric(12, 2)', 'number'],
      ['status', 'string', 'string'],
      ['score', 'float64', 'number'],
    ]);
    // Statistics: TABLESAMPLE SYSTEM bounded by sampleRows for the large table, every one with a byte cap.
    const stats = log.queries.filter((q) => /^SELECT COUNT\(\*\) AS total|LIMIT 51$/.test(q.query));
    expect(stats.length).toBeGreaterThan(0);
    expect(stats.every((q) => q['maximumBytesBilled'] === String(BIGQUERY_MAX_BYTES.statistics))).toBe(true);
    expect(stats.some((q) => /FROM \(SELECT `order_id`, `customer_id`, `amount`, `status`, `score` FROM `acme-prod`\.`shop`\.`orders` TABLESAMPLE SYSTEM \(0\.48 PERCENT\) LIMIT 1000\)/.test(q.query))).toBe(true);
    expect(log.queries.filter((q) => /INFORMATION_SCHEMA\.(TABLES|COLUMNS)/.test(q.query)).every((q) => q['maximumBytesBilled'] === undefined)).toBe(true);
    // Nested fields are not scanned; the struct column itself gets no distinct count.
    expect(log.queries.some((q) => /address\.city/.test(q.query))).toBe(false);
    expect(customers.fields.find((f) => f.name === 'address')!.stats).toMatchObject({ distinctCount: null, nullFraction: 1 / 40 });
    const status = orders.fields.find((f) => f.name === 'status')!;
    expect(status.stats).toMatchObject({ nullFraction: 0, distinctCount: 3, quality: 'sampled' });
    expect(status.topValues).toEqual([{ v: 'completed', n: 700 }, { v: 'shipped', n: 200 }, { v: 'cancelled', n: 100 }]);
    expect(orders.fields.find((f) => f.name === 'score')!.range).toEqual({ min: 0.1, max: 0.9 });
    expect(raw.lineage).toEqual([{ from: { namespace: ['acme-prod', 'shop'], name: 'orders' }, to: { namespace: ['acme-prod', 'shop'], name: 'customers' }, via: 'query_log', fields: [] }]);
    const usageQueries = log.queries.filter((q) => /JOBS_BY_PROJECT/.test(q.query));
    expect(usageQueries.every((q) => q['maximumBytesBilled'] === String(BIGQUERY_MAX_BYTES.usage))).toBe(true);
    const ordersUsage = raw.usage.find((u) => u.dataset.name === 'orders')!;
    expect(ordersUsage.queries30d).toBe(20); // from referenced_tables
    expect(ordersUsage.joins).toEqual([{ with: { namespace: ['acme-prod', 'shop'], name: 'customers' }, on: [['customer_id', 'customer_id']], count: 12 }]);
    expect(ordersUsage.aggregates).toEqual([{ fn: 'sum', field: 'amount', filterFields: ['status'], count: 12 }]);
    expect(raw.usage.find((u) => u.dataset.name === 'customers')!.queries30d).toBe(5);
    expect(raw.usage.some((u) => u.dataset.name === 'hits')).toBe(false);
    expect(JSON.stringify(raw)).not.toMatch(/secret-literal/);
  });

  it('falls back to per-dataset INFORMATION_SCHEMA without project-level access', async () => {
    const answer = (sql: string): Answer => {
      if (/region-/.test(sql)) return { error: 'Access Denied: Table acme-prod:region-eu.INFORMATION_SCHEMA.TABLES: User does not have permission', reason: 'accessDenied', status: 403 };
      return shop(sql.replace(/`acme-prod`\.`shop`\.INFORMATION_SCHEMA\.(TABLES|COLUMNS|COLUMN_FIELD_PATHS|TABLE_OPTIONS)/, '`acme-prod`.`region-eu`.INFORMATION_SCHEMA.$1'));
    };
    const log = newLog();
    const c = new BigQueryConnector({ projectId: 'acme-prod', auth: { type: 'token', accessToken: 't' }, baseUrl: BASE, fetch: fakeBigQuery(answer, log) });
    const raw = await c.extract({ profile: 'catalog', scanAllowed: false, include: [['acme-prod', 'shop']] });
    expect(raw.datasets.map((d) => d.name)).toEqual(['customers', 'orders', 'orders_v']);
    expect(log.queries.some((q) => /`acme-prod`\.`shop`\.INFORMATION_SCHEMA\.COLUMNS/.test(q.query))).toBe(true);
    // Catalog mode reads no table data.
    expect(log.queries.some((q) => /TABLESAMPLE|COUNT\(\*\) AS total/.test(q.query))).toBe(false);
    expect(raw.usage).toEqual([]);
  });

  it('validates SQL with dry runs only and classifies failures', async () => {
    const answer = (sql: string): Answer => {
      if (/missing/.test(sql)) return { error: 'Not found: Table acme-prod:shop.missing was not found in location EU', reason: 'notFound', status: 404 };
      if (/FORM/.test(sql)) return { error: 'Syntax error: Expected end of input but got identifier "t" at [1:15]', reason: 'invalidQuery' };
      if (/secret/.test(sql)) return { error: 'Access Denied: Table acme-prod:hr.secret: User does not have permission to query table', reason: 'accessDenied', status: 403 };
      if (/\+ 1/.test(sql)) return { error: "No matching signature for operator + for argument types: STRING, INT64 near 'abc'", reason: 'invalidQuery' };
      return { cols: [], rows: [] };
    };
    const log = newLog();
    const c = new BigQueryConnector({ projectId: 'acme-prod', location: 'EU', auth: { type: 'token', accessToken: 't' }, baseUrl: BASE, fetch: fakeBigQuery(answer, log) });
    expect(await c.validateSql('WITH big AS (SELECT * FROM shop.orders WHERE amount > 10) SELECT SUM(b.amount) FROM big b JOIN `acme-prod.shop.customers` c USING (customer_id);', 10_000)).toEqual({
      status: 'pass',
      referenced: { datasets: ['shop.customers', 'shop.orders'], fields: [] },
    });
    expect(await c.validateSql('SELECT 1 FROM shop.missing', 10_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await c.validateSql('SELECT 1 FORM t', 10_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await c.validateSql('SELECT * FROM hr.secret', 10_000)).toMatchObject({ status: 'fail', errorClass: 'permission' });
    const typed = await c.validateSql("SELECT 'abc' + 1", 10_000);
    expect(typed).toMatchObject({ status: 'fail', errorClass: 'type' });
    expect(typed.message).not.toMatch(/abc/);
    expect(await c.validateSql('SELECT 1; DROP TABLE t', 10_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    // Every request was a dry run: nothing executed.
    expect(log.queries).toHaveLength(5);
    expect(log.queries.every((q) => q['dryRun'] === true)).toBe(true);
    expect(referencedFromBigQuerySql('SELECT * FROM `other-proj.ds.t` JOIN ds2.u ON TRUE', 'acme-prod').datasets).toEqual(['ds2.u', 'other-proj.ds.t']);
    expect(bigQueryErrorClass(Object.assign(new Error('Query exceeded limit for bytes billed'), { reason: 'bytesBilledLimitExceeded' }))).toBe('other');
  });

  it('reports a failed connection from test()', async () => {
    const fail = (async () => new Response(JSON.stringify({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }), { status: 401 })) as unknown as typeof fetch;
    const c = new BigQueryConnector({ projectId: 'acme-prod', auth: { type: 'token', accessToken: 'expired' }, baseUrl: BASE, fetch: fail });
    expect(await c.test()).toMatchObject({ connected: false, errorClass: 'permission' });
  });

  it('states the byte caps in the grants script and refuses plain-HTTP endpoints', () => {
    const c = new BigQueryConnector({ projectId: 'acme-prod', auth: { type: 'token', accessToken: 't' } });
    expect(c.grantsScript('scan')).toMatch(/maximumBytesBilled/);
    expect(c.grantsScript('scan')).toMatch(/roles\/bigquery\.dataViewer/);
    expect(c.grantsScript('catalog')).not.toMatch(/roles\/bigquery\.dataViewer/);
    expect(() => new BigQueryConnector({ projectId: 'p', auth: { type: 'token', accessToken: 't' }, baseUrl: 'http://bigquery.example.com' })).toThrow(/https/);
    expect(() => new BigQueryConnector({ projectId: 'p', auth: { type: 'token', accessToken: 't' }, tokenUrl: 'http://oauth.example.com/token' })).toThrow(/https/);
  });
});
