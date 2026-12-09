import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normalizeSnowflakeQuery, referencedFromSnowflakePlan, SnowflakeConnector, snowflakeErrorClass, snowflakeJwtAccount } from '../src/index.ts';

// Snowflake through a fake SQL API v2: statements answered by pattern, one that
// stays running (202) for a poll, results split into partitions, key-pair JWT
// and programmatic access token auth, and failures with Snowflake error codes.
// No real account is involved.

type Answer = { cols: string[]; rows: Array<Array<string | null>> } | { error: string; code: string; sqlState?: string };

interface Log {
  sql: string[];
  bodies: Array<Record<string, unknown>>;
  headers: Headers[];
  polls: number;
  partitions: number[];
}

const newLog = (): Log => ({ sql: [], bodies: [], headers: [], polls: 0, partitions: [] });

function fakeSnowflake(answer: (sql: string) => Answer, log: Log, opts: { status?: number } = {}): typeof fetch {
  const results = new Map<string, Answer>();
  let n = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const done = (handle: string, a: Answer) =>
    'error' in a
      ? json({ code: a.code, sqlState: a.sqlState ?? '42000', message: a.error, statementHandle: handle }, 422)
      : json({
          code: '090001',
          statementHandle: handle,
          message: 'Statement executed successfully.',
          // Results longer than two rows come in two partitions.
          resultSetMetaData: { numRows: a.rows.length, format: 'jsonv2', rowType: a.cols.map((name) => ({ name, type: 'text' })), partitionInfo: a.rows.length > 2 ? [{ rowCount: 2 }, { rowCount: a.rows.length - 2 }] : [{ rowCount: a.rows.length }] },
          data: a.rows.slice(0, 2),
        });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    log.headers.push(new Headers(init?.headers));
    if (opts.status) return json({ code: '390144', message: 'JWT token is invalid.' }, opts.status);
    if (url.pathname === '/api/v2/statements' && init?.method === 'POST') {
      expect(url.searchParams.get('requestId')).toMatch(/^[0-9a-f-]{36}$/);
      const body = JSON.parse(String(init.body)) as { statement: string };
      log.sql.push(body.statement);
      log.bodies.push(body);
      const handle = `01b-${++n}`;
      const a = answer(body.statement);
      results.set(handle, a);
      // The CURRENT_USER probe stays running once, so the client has to poll.
      if (/CURRENT_USER/.test(body.statement)) return json({ code: '333334', message: 'Asynchronous execution in progress.', statementHandle: handle, statementStatusUrl: `/api/v2/statements/${handle}` }, 202);
      return done(handle, a);
    }
    const poll = /^\/api\/v2\/statements\/([\w-]+)$/.exec(url.pathname);
    if (poll && init?.method === 'GET') {
      const a = results.get(poll[1]!)!;
      const partition = url.searchParams.get('partition');
      if (partition) {
        log.partitions.push(Number(partition));
        return json({ data: 'rows' in a ? a.rows.slice(2) : [] });
      }
      log.polls++;
      return done(poll[1]!, a);
    }
    return json({ code: '000404', message: url.pathname }, 404);
  }) as typeof fetch;
}

function shop(sql: string): Answer {
  if (/CURRENT_USER/.test(sql)) return { cols: ['U'], rows: [['COLLECTOR']] };
  if (sql === 'SHOW DATABASES') return { cols: ['created_on', 'name', 'kind', 'comment'], rows: [['x', 'ANALYTICS', 'STANDARD', null], ['x', 'SNOWFLAKE', 'APPLICATION', null], ['x', 'RAW', 'STANDARD', null]] };
  if (/FROM "ANALYTICS"\.INFORMATION_SCHEMA\.SCHEMATA/.test(sql)) return { cols: ['SCHEMA_NAME', 'COMMENT'], rows: [['PUBLIC', null], ['SHOP', 'Shop data']] };
  if (/FROM "ANALYTICS"\.INFORMATION_SCHEMA\.TABLES WHERE TABLE_SCHEMA IN \('SHOP'\)/.test(sql))
    return {
      cols: ['TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE', 'ROW_COUNT', 'COMMENT', 'LAST_ALTERED'],
      rows: [
        ['SHOP', 'CUSTOMERS', 'BASE TABLE', '40', 'One row per customer', '2026-12-01T10:00:00.000+00:00'],
        ['SHOP', 'ORDERS', 'BASE TABLE', '250000', null, '2026-12-02T10:00:00.000+00:00'],
        ['SHOP', 'ORDERS_V', 'VIEW', null, null, null],
      ],
    };
  if (/FROM "ANALYTICS"\.INFORMATION_SCHEMA\.COLUMNS WHERE TABLE_SCHEMA IN \('SHOP'\)/.test(sql))
    return {
      cols: ['TABLE_SCHEMA', 'TABLE_NAME', 'COLUMN_NAME', 'ORDINAL_POSITION', 'DATA_TYPE', 'CHARACTER_MAXIMUM_LENGTH', 'NUMERIC_PRECISION', 'NUMERIC_SCALE', 'IS_NULLABLE', 'COMMENT'],
      rows: [
        ['SHOP', 'CUSTOMERS', 'CUSTOMER_ID', '1', 'NUMBER', null, '38', '0', 'NO', null],
        ['SHOP', 'CUSTOMERS', 'SEGMENT', '2', 'TEXT', '16', null, null, 'YES', 'Sales segment'],
        ['SHOP', 'ORDERS', 'ORDER_ID', '1', 'NUMBER', null, '38', '0', 'NO', null],
        ['SHOP', 'ORDERS', 'CUSTOMER_ID', '2', 'NUMBER', null, '38', '0', 'YES', null],
        ['SHOP', 'ORDERS', 'AMOUNT', '3', 'NUMBER', null, '12', '2', 'YES', null],
        ['SHOP', 'ORDERS', 'STATUS', '4', 'TEXT', '20', null, null, 'YES', null],
        ['SHOP', 'ORDERS', 'PAYLOAD', '5', 'VARIANT', null, null, null, 'YES', null],
        ['SHOP', 'ORDERS_V', 'ORDER_ID', '1', 'NUMBER', null, '38', '0', 'YES', null],
      ],
    };
  if (sql === 'SHOW PRIMARY KEYS IN SCHEMA "ANALYTICS"."SHOP"')
    return {
      cols: ['created_on', 'database_name', 'schema_name', 'table_name', 'column_name', 'key_sequence', 'constraint_name'],
      rows: [['x', 'ANALYTICS', 'SHOP', 'CUSTOMERS', 'CUSTOMER_ID', '1', 'PK_C'], ['x', 'ANALYTICS', 'SHOP', 'ORDERS', 'ORDER_ID', '1', 'PK_O']],
    };
  if (sql === 'SHOW UNIQUE KEYS IN SCHEMA "ANALYTICS"."SHOP"') return { cols: ['created_on', 'database_name', 'schema_name', 'table_name', 'column_name', 'key_sequence', 'constraint_name'], rows: [['x', 'ANALYTICS', 'SHOP', 'CUSTOMERS', 'SEGMENT', '1', 'UQ_SEG']] };
  if (sql === 'SHOW IMPORTED KEYS IN SCHEMA "ANALYTICS"."SHOP"')
    return {
      cols: ['created_on', 'pk_database_name', 'pk_schema_name', 'pk_table_name', 'pk_column_name', 'fk_database_name', 'fk_schema_name', 'fk_table_name', 'fk_column_name', 'key_sequence', 'fk_name', 'pk_name'],
      rows: [['x', 'ANALYTICS', 'SHOP', 'CUSTOMERS', 'CUSTOMER_ID', 'ANALYTICS', 'SHOP', 'ORDERS', 'CUSTOMER_ID', '1', 'FK_O_C', 'PK_C']],
    };
  if (/^SELECT COUNT\(\*\) AS total, /.test(sql)) {
    const orders = /"ORDERS"/.test(sql);
    const k = orders ? 5 : 2;
    const cols = ['TOTAL', ...Array.from({ length: k }, (_, i) => [`N${i}`, `D${i}`, `L${i}`, `LO${i}`, `HI${i}`]).flat()];
    const row = orders
      ? ['1000', '0', '1000', '6', '1', '9999', '10', '900', '3', '1', '40', '0', '800', '5', '1.00', '99.00', '0', '3', '7', 'cancelled', 'shipped', '5', null, '20', null, null]
      : ['40', '0', '40', '2', '1', '40', '0', '3', '6', 'enterprise', 'smb'];
    return { cols, rows: [row] };
  }
  if (/GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 51/.test(sql)) return { cols: ['V', 'N'], rows: [['completed', '700'], ['shipped', '200'], ['cancelled', '100']] };
  if (/ACCESS_HISTORY h, LATERAL FLATTEN\(input => h\.BASE_OBJECTS_ACCESSED\)/.test(sql)) return { cols: ['S', 'T'], rows: [['ANALYTICS.SHOP.ORDERS', 'ANALYTICS.SHOP.CUSTOMERS'], ['RAW.X.Y', 'ANALYTICS.SHOP.ORDERS']] };
  if (/directSources/.test(sql)) return { cols: ['S', 'SC', 'T', 'TC'], rows: [['ANALYTICS.SHOP.ORDERS', 'CUSTOMER_ID', 'ANALYTICS.SHOP.CUSTOMERS', 'CUSTOMER_ID']] };
  if (/OBJECT_DEPENDENCIES/.test(sql)) return { cols: ['S', 'T'], rows: [['ANALYTICS.SHOP.ORDERS', 'ANALYTICS.SHOP.ORDERS_V']] };
  if (/QUERY_HISTORY/.test(sql))
    return {
      cols: ['Q', 'DB', 'SCH', 'N'],
      rows: [
        ["select sum(o.amount) from orders o join shop.customers c on o.customer_id = c.customer_id where o.status = 'secret-literal'", 'ANALYTICS', 'SHOP', '12'],
        ['SELECT count(*) FROM analytics.shop.customers', 'OTHER', 'PUBLIC', '3'],
      ],
    };
  return { error: `SQL compilation error: Object '${sql.slice(0, 40)}' does not exist or not authorized.`, code: '002003', sqlState: '42S02' };
}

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
