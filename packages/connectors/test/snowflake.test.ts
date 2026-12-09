import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type Answer, type Log, newLog, fakeSnowflake, shop } from './fakes/snowflake.ts';
import { normalizeSnowflakeQuery, referencedFromSnowflakePlan, SnowflakeConnector, snowflakeErrorClass, snowflakeJwtAccount } from '../src/index.ts';

// Snowflake through a fake SQL API v2: statements answered by pattern, one that
// stays running (202) for a poll, results split into partitions, key-pair JWT
// and programmatic access token auth, and failures with Snowflake error codes.
// No real account is involved.

function keyPair(passphrase?: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: passphrase ? { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase } : { type: 'pkcs8', format: 'pem' },
  });
  return { privateKey, publicKey };
}

describe('Snowflake connector', () => {
  it('signs a key-pair JWT that verifies with the public key, from an encrypted PKCS#8 key', async () => {
    const { privateKey, publicKey } = keyPair('s3cret');
    const log = newLog();
    const c = new SnowflakeConnector({ account: 'xy12345.eu-central-1', user: 'collector', warehouse: 'META_WH', role: 'METADATA_COLLECTOR', auth: { type: 'keypair', privateKey, passphrase: 's3cret' }, statementTimeoutMs: 45_000, baseUrl: 'http://127.0.0.1:9', fetch: fakeSnowflake(shop, log) });
    expect(await c.query('SELECT CURRENT_USER() AS u')).toEqual([{ u: 'COLLECTOR' }]);
    expect(log.polls).toBe(1);
    const h = log.headers[0]!;
    expect(h.get('x-snowflake-authorization-token-type')).toBe('KEYPAIR_JWT');
    const jwt = h.get('authorization')!.replace(/^Bearer /, '');
    const [head, payload, sig] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss: string; sub: string; iat: number; exp: number };
    const fp = createHash('sha256').update(createPublicKey(publicKey).export({ type: 'spki', format: 'der' })).digest('base64');
    expect(claims.sub).toBe('XY12345.COLLECTOR');
    expect(claims.iss).toBe(`XY12345.COLLECTOR.SHA256:${fp}`);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(3600);
    expect(verify('sha256', Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
    // Warehouse, role and timeout travel with every statement.
    expect(log.bodies[0]).toMatchObject({ statement: 'SELECT CURRENT_USER() AS u', warehouse: 'META_WH', role: 'METADATA_COLLECTOR', timeout: 45 });
    // The poll reuses the cached JWT.
    expect(log.headers[1]!.get('authorization')).toBe(h.get('authorization'));
    expect(snowflakeJwtAccount('myorg-myaccount')).toBe('MYORG-MYACCOUNT');
  });

  it('extracts INFORMATION_SCHEMA metadata, informational keys, sampled statistics, lineage and usage', async () => {
    const log = newLog();
    const c = new SnowflakeConnector({ account: 'myorg-myaccount', user: 'collector', warehouse: 'META_WH', auth: { type: 'pat', token: 'pat-1' }, sampleRows: 1000, baseUrl: 'http://localhost:9', fetch: fakeSnowflake(shop, log) });
    const raw = await c.extract({ profile: 'scan', scanAllowed: true, include: [['analytics', 'SHOP']] });
    expect(log.headers.every((h) => h.get('authorization') === 'Bearer pat-1' && h.get('x-snowflake-authorization-token-type') === 'PROGRAMMATIC_ACCESS_TOKEN')).toBe(true);
    expect(raw.namespaces).toEqual([{ path: ['ANALYTICS', 'SHOP'], comment: 'Shop data' }]);
    expect(raw.failedNamespaces).toEqual([]);
    expect(log.sql.some((s) => /"RAW"|"SNOWFLAKE"/.test(s))).toBe(false);
    expect(raw.datasets.map((d) => [d.name, d.kind, d.rowCount, d.rowCountQuality])).toEqual([
      ['CUSTOMERS', 'table', 40, 'exact'],
      ['ORDERS', 'table', 250000, 'exact'],
      ['ORDERS_V', 'view', null, null],
    ]);
    const customers = raw.datasets[0]!;
    expect(customers).toMatchObject({ namespace: ['ANALYTICS', 'SHOP'], comment: 'One row per customer', freshnessAt: '2026-12-01T10:00:00.000Z', keys: { primary: ['CUSTOMER_ID'], unique: [['SEGMENT']], foreign: [] } });
    const orders = raw.datasets[1]!;
    expect(orders.keys).toEqual({ primary: ['ORDER_ID'], unique: [], foreign: [{ fields: ['CUSTOMER_ID'], refNamespace: ['ANALYTICS', 'SHOP'], ref: 'CUSTOMERS', refFields: ['CUSTOMER_ID'] }] });
    expect(orders.fields.map((f) => [f.name, f.ordinal, f.nativeType, f.logicalType])).toEqual([
      ['ORDER_ID', 1, 'number(38,0)', 'integer'],
      ['CUSTOMER_ID', 2, 'number(38,0)', 'integer'],
      ['AMOUNT', 3, 'number(12,2)', 'number'],
      ['STATUS', 4, 'varchar(20)', 'string'],
      ['PAYLOAD', 5, 'variant', 'json'],
    ]);
    // 250000 rows, more than the sample: sampled column statistics; 40 rows: the whole table.
    expect(log.sql.some((s) => /FROM \(SELECT \* FROM "ANALYTICS"\."SHOP"\."ORDERS" SAMPLE \(1000 ROWS\)\)/.test(s))).toBe(true);
    expect(log.sql.some((s) => /FROM "ANALYTICS"\."SHOP"\."CUSTOMERS"$/.test(s))).toBe(true);
    expect(log.sql.some((s) => /COUNT\(\*\) AS total.*"ORDERS_V"/.test(s))).toBe(false);
    const status = orders.fields.find((f) => f.name === 'STATUS')!;
    expect(status.stats).toMatchObject({ nullFraction: 0, distinctCount: 3, quality: 'sampled' });
    expect(status.range).toEqual({ min: 'cancelled', max: 'shipped' });
    expect(status.topValues).toEqual([{ v: 'completed', n: 700 }, { v: 'shipped', n: 200 }, { v: 'cancelled', n: 100 }]);
    // High-cardinality and json columns get no top values.
    expect(orders.fields.find((f) => f.name === 'ORDER_ID')!.topValues).toBeUndefined();
    expect(orders.fields.find((f) => f.name === 'PAYLOAD')!.stats).toMatchObject({ distinctCount: null });
    expect(log.sql.filter((s) => /LIMIT 51$/.test(s))).toHaveLength(3); // STATUS, and CUSTOMER_ID and SEGMENT of the 40-row table
    // INFORMATION_SCHEMA.COLUMNS has 8 rows: two arrive with the first response, the rest from partition 1.
    expect(log.partitions.length).toBeGreaterThan(0);
    expect(log.partitions.every((p) => p === 1)).toBe(true);
    expect(raw.lineage).toEqual([
      { from: { namespace: ['ANALYTICS', 'SHOP'], name: 'ORDERS' }, to: { namespace: ['ANALYTICS', 'SHOP'], name: 'CUSTOMERS' }, via: 'query_log', fields: [{ from: 'CUSTOMER_ID', to: 'CUSTOMER_ID' }] },
      { from: { namespace: ['ANALYTICS', 'SHOP'], name: 'ORDERS' }, to: { namespace: ['ANALYTICS', 'SHOP'], name: 'ORDERS_V' }, via: 'view', fields: [] },
    ]);
    const ordersUsage = raw.usage.find((u) => u.dataset.name === 'ORDERS')!;
    expect(ordersUsage.joins).toEqual([{ with: { namespace: ['ANALYTICS', 'SHOP'], name: 'CUSTOMERS' }, on: [['CUSTOMER_ID', 'CUSTOMER_ID']], count: 12 }]);
    expect(ordersUsage.aggregates).toEqual([{ fn: 'sum', field: 'AMOUNT', filterFields: ['STATUS'], count: 12 }]);
    expect(raw.usage.find((u) => u.dataset.name === 'CUSTOMERS')!.queries30d).toBe(15);
    expect(JSON.stringify(raw)).not.toMatch(/secret-literal/);
  });

  it('falls back to one INFORMATION_SCHEMA pass per schema and reports failed schemas', async () => {
    const answer = (sql: string): Answer => {
      if (/SCHEMATA/.test(sql)) return { cols: ['SCHEMA_NAME', 'COMMENT'], rows: [['A', null], ['B', null]] };
      if (/IN \('A', 'B'\)/.test(sql)) return { error: 'Information schema query returned too much data.', code: '090030' };
      if (/TABLES WHERE TABLE_SCHEMA IN \('A'\)/.test(sql)) return { cols: ['TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE', 'ROW_COUNT', 'COMMENT', 'LAST_ALTERED'], rows: [['A', 'T', 'BASE TABLE', '1', null, null]] };
      if (/COLUMNS WHERE TABLE_SCHEMA IN \('A'\)/.test(sql)) return { cols: ['TABLE_SCHEMA', 'TABLE_NAME', 'COLUMN_NAME', 'ORDINAL_POSITION', 'DATA_TYPE'], rows: [['A', 'T', 'X', '1', 'BOOLEAN']] };
      if (/^SHOW (PRIMARY|UNIQUE|IMPORTED)/.test(sql)) return { cols: [], rows: [] };
      return { error: 'Insufficient privileges to operate on schema', code: '003001' };
    };
    const c = new SnowflakeConnector({ account: 'acc', user: 'u', warehouse: 'w', auth: { type: 'pat', token: 't' }, baseUrl: 'http://127.0.0.1:9', fetch: fakeSnowflake(answer, newLog()) });
    const raw = await c.extract({ profile: 'catalog', scanAllowed: false, include: [['DB']] });
    expect(raw.datasets.map((d) => [d.namespace, d.name, d.fields[0]?.logicalType])).toEqual([[['DB', 'A'], 'T', 'boolean']]);
    expect(raw.failedNamespaces).toEqual([['DB', 'B']]);
  });

  it('validates SQL with EXPLAIN USING TEXT only and classifies failures', async () => {
    const plan = `GlobalStats:
    partitionsTotal=2
    partitionsAssigned=2
    bytesAssigned=2048
Operations:
1:0     ->Result  SUM(O.AMOUNT)
1:1          ->Aggregate  aggExprs: [SUM(O.AMOUNT)]
1:2               ->InnerJoin  joinKey: (C.CUSTOMER_ID = O.CUSTOMER_ID)
1:3                    ->TableScan  ANALYTICS.SHOP.ORDERS  CUSTOMER_ID, AMOUNT  {partitionsTotal=1, partitionsAssigned=1, bytesAssigned=1024}
1:4                    ->TableScan  ANALYTICS.SHOP.CUSTOMERS  CUSTOMER_ID  {partitionsTotal=1, partitionsAssigned=1, bytesAssigned=1024}
`;
    const answer = (sql: string): Answer => {
      if (/^EXPLAIN USING TEXT SELECT sum\(o\.amount\)/.test(sql)) return { cols: ['content'], rows: [[plan]] };
      if (/missing/.test(sql)) return { error: "SQL compilation error:\nObject 'MISSING' does not exist or not authorized.", code: '002003', sqlState: '42S02' };
      if (/FORM/.test(sql)) return { error: "SQL compilation error:\nsyntax error line 1 at position 16 unexpected 'FORM'.", code: '001003', sqlState: '42000' };
      if (/timeout/.test(sql)) return { error: 'Statement reached its statement or warehouse timeout of 60 second(s) and was canceled.', code: '000630', sqlState: '57014' };
      return { error: "Numeric value 'abc' is not recognized", code: '100038', sqlState: '22018' };
    };
    const log = newLog();
    const c = new SnowflakeConnector({ account: 'acc', user: 'u', warehouse: 'w', auth: { type: 'pat', token: 't' }, baseUrl: 'http://127.0.0.1:9', fetch: fakeSnowflake(answer, log) });
    expect(await c.validateSql('SELECT sum(o.amount) FROM shop.orders o JOIN shop.customers c ON c.customer_id = o.customer_id;', 10_000)).toEqual({
      status: 'pass',
      referenced: { datasets: ['SHOP.CUSTOMERS', 'SHOP.ORDERS'], fields: ['CUSTOMERS.CUSTOMER_ID', 'ORDERS.AMOUNT', 'ORDERS.CUSTOMER_ID'] },
    });
    expect(await c.validateSql('SELECT 1 FROM missing', 10_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await c.validateSql('SELECT 1 FORM t', 10_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await c.validateSql('SELECT timeout FROM t', 10_000)).toMatchObject({ status: 'fail', errorClass: 'timeout' });
    const typed = await c.validateSql("SELECT 'abc'::NUMBER", 10_000);
    expect(typed).toMatchObject({ status: 'fail', errorClass: 'type' });
    expect(typed.message).not.toMatch(/abc/);
    expect(await c.validateSql('SELECT 1; DROP TABLE t', 10_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    // Nothing but EXPLAIN reached the warehouse.
    expect(log.sql.length).toBe(5);
    expect(log.sql.every((s) => s.startsWith('EXPLAIN USING TEXT '))).toBe(true);
    expect(referencedFromSnowflakePlan('->TableScan  DB."My Schema".T  A  {}')).toEqual({ datasets: ['My Schema.T'], fields: ['T.A'] });
  });

  it('reports authentication failures from test() as a permission error', async () => {
    const { privateKey } = keyPair();
    const c = new SnowflakeConnector({ account: 'acc', user: 'u', warehouse: 'w', auth: { type: 'keypair', privateKey }, baseUrl: 'http://127.0.0.1:9', fetch: fakeSnowflake(shop, newLog(), { status: 401 }) });
    expect(await c.test()).toMatchObject({ connected: false, errorClass: 'permission' });
    expect(snowflakeErrorClass(Object.assign(new Error('x'), { code: '002003' }))).toBe('unknown_object');
  });

  it('normalizes query text: unquoted names upper-cased, literals dropped, bare tables qualified', () => {
    expect(normalizeSnowflakeQuery(`select "MixedCase".a, 'it''s' from orders o join "s"."T" -- note\nwhere x = 1`, 'SHOP')).toBe(`SELECT MixedCase.A, '?' FROM SHOP.ORDERS O JOIN s.T  \nWHERE X = 1`);
  });

  it('refuses a plain-HTTP origin and a missing passphrase', () => {
    expect(() => new SnowflakeConnector({ account: 'acc', user: 'u', warehouse: 'w', auth: { type: 'pat', token: 't' }, baseUrl: 'http://acc.snowflakecomputing.com' })).toThrow(/https/);
    const { privateKey } = keyPair('pw');
    expect(() => new SnowflakeConnector({ account: 'acc', user: 'u', warehouse: 'w', auth: { type: 'keypair', privateKey } })).toThrow();
  });
});
