import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type Answer, type Log, newLog, BASE, fakeBigQuery, modified, shop } from './fakes/bigquery.ts';
import { BIGQUERY_MAX_BYTES, BIGQUERY_SCOPES, BigQueryConnector, bigQueryErrorClass, referencedFromBigQuerySql } from '../src/index.ts';

// BigQuery through a fake REST API v2: a JWT-bearer token exchange, paged
// datasets.list, jobs.query answered by pattern with one job that is not
// complete on the first response, paged getQueryResults, dry runs and errors in
// Google's error format. No real project is involved.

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
