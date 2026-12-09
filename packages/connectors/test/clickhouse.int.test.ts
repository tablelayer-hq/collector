import { Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClickHouseConnector, clickhouseType, type RawSource } from '../src/index.ts';
import { LoopbackContainer } from './containers.ts';

let container: StartedTestContainer;
let url: string;
let connector: ClickHouseConnector;
let catalog: RawSource;
let scan: RawSource;

async function admin(sql: string, user = 'admin', password = 'adminpw'): Promise<string> {
  const res = await fetch(`${url}/`, { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` }, body: sql });
  const text = await res.text();
  if (!res.ok) throw new Error(text);
  return text;
}

const SEED = [
  'CREATE DATABASE shop COMMENT \'sales data\'',
  'CREATE DATABASE other',
  `CREATE TABLE shop.customers (
     id UInt32, email String COMMENT 'contact address', status LowCardinality(String),
     created_at DateTime64(3, 'UTC'), score Nullable(Float64), tags Array(String)
   ) ENGINE = MergeTree ORDER BY id COMMENT 'people who buy'`,
  `CREATE TABLE shop.orders (
     id UInt64, customer_id UInt32, status Enum8('pending' = 1, 'shipped' = 2, 'cancelled' = 3),
     amount Nullable(Decimal(10, 2)), notes LowCardinality(Nullable(String)), day Date
   ) ENGINE = MergeTree PRIMARY KEY (customer_id, id) ORDER BY (customer_id, id, day)`,
  `CREATE TABLE shop.events (id UInt64, kind LowCardinality(String), at DateTime)
   ENGINE = MergeTree ORDER BY (kind, intHash32(id)) SAMPLE BY intHash32(id)`,
  'CREATE VIEW shop.open_orders AS SELECT id, customer_id FROM shop.orders WHERE status = \'pending\'',
  'CREATE TABLE other.misc (id UInt8) ENGINE = Memory',
  `INSERT INTO shop.customers SELECT number + 1, concat('user', toString(number + 1), '@example.test'), if(number % 4 = 0, 'inactive', 'active'),
     toDateTime64('2024-01-01 10:00:00', 3, 'UTC') + toIntervalDay(number % 28), if(number % 5 = 0, NULL, number / 2), ['a'] FROM numbers(40)`,
  `INSERT INTO shop.orders SELECT number + 1, (number % 30) + 1, (number % 3) + 1, if(number % 10 = 0, NULL, toDecimal64(number * 3.5, 2)),
     concat('Leave at door ', toString(number)), toDate('2024-02-01') + number % 7 FROM numbers(120)`,
  `INSERT INTO shop.events SELECT number, ['view', 'click', 'buy'][number % 3 + 1], toDateTime('2024-03-01 00:00:00') + number FROM numbers(5000)`,
];

beforeAll(async () => {
  container = await new LoopbackContainer('clickhouse/clickhouse-server:26.11.7.10', 'clickhouse')
    .withLoopbackPorts(8123)
    .withEnvironment({ CLICKHOUSE_USER: 'admin', CLICKHOUSE_PASSWORD: 'adminpw', CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: '1' })
    .withResourcesQuota({ memory: 2, cpu: 1 })
    .withUlimits({ nofile: { soft: 262144, hard: 262144 } })
    .withWaitStrategy(Wait.forHttp('/ping', 8123).forStatusCode(200))
    .withStartupTimeout(180_000)
    .start();
  url = `http://127.0.0.1:${container.getMappedPort(8123)}`;
  for (const sql of SEED) await admin(sql);
  for (let i = 0; i < 3; i++) await admin("SELECT c.email, sum(o.amount) FROM shop.orders AS o JOIN shop.customers AS c ON o.customer_id = c.id WHERE o.status = 'shipped' GROUP BY c.email FORMAT Null");
  await admin('SYSTEM FLUSH LOGS');
  connector = new ClickHouseConnector({ url, user: 'admin', password: 'adminpw', sampleRows: 1000, statementTimeoutMs: 20_000 });
  catalog = await connector.extract({ profile: 'catalog', scanAllowed: false });
  scan = await connector.extract({ profile: 'scan', scanAllowed: true, include: [['shop']] });
}, 240_000);

afterAll(async () => {
  await connector?.close();
  await container?.stop();
});

const ds = (src: RawSource, name: string) => src.datasets.find((d) => d.name === name)!;
const field = (src: RawSource, table: string, name: string) => ds(src, table).fields.find((f) => f.name === name)!;

describe('ClickHouse connector (real engine)', () => {
  it('maps wrapped types', () => {
    expect(clickhouseType('LowCardinality(Nullable(String))')).toEqual({ logicalType: 'string', nullable: true });
    expect(clickhouseType("DateTime64(3, 'UTC')")).toEqual({ logicalType: 'timestamp', nullable: false });
    expect(clickhouseType('Nullable(Decimal(10, 2))')).toEqual({ logicalType: 'number', nullable: true });
    expect(clickhouseType('SimpleAggregateFunction(sum, UInt64)')).toEqual({ logicalType: 'integer', nullable: false });
    expect(clickhouseType('Map(String, UInt8)').logicalType).toBe('json');
    expect(() => new ClickHouseConnector({ url: 'http://ch.internal:8123', user: 'u', password: 'p' })).toThrow(/https/);
  });

  it('reports features', async () => {
    expect(await connector.test()).toMatchObject({ connected: true, features: { catalog: true, scan: true, usage: true, explain: true }, missingGrants: [] });
    const bad = new ClickHouseConnector({ url, user: 'admin', password: 'wrong' });
    expect(await bad.test()).toMatchObject({ connected: false, errorClass: 'permission' });
  });

  it('runs every request read-only', async () => {
    await expect(connector.query('CREATE TABLE shop.x (a UInt8) ENGINE = Memory', 5_000, false)).rejects.toThrow(/READONLY|readonly/);
  });

  it('lists namespaces without system databases and honours include', () => {
    expect(catalog.namespaces).toEqual([{ path: ['default'], comment: null }, { path: ['other'], comment: null }, { path: ['shop'], comment: 'sales data' }]);
    expect(scan.namespaces.map((n) => n.path)).toEqual([['shop']]);
    expect(catalog.failedNamespaces).toEqual([]);
  });

  it('reads datasets, keys, types and comments', () => {
    expect(catalog.datasets.map((d) => `${d.namespace.join('.')}.${d.name}:${d.kind}`).sort()).toEqual(['other.misc:table', 'shop.customers:table', 'shop.events:table', 'shop.open_orders:view', 'shop.orders:table']);
    const customers = ds(catalog, 'customers');
    expect(customers).toMatchObject({ comment: 'people who buy', rowCount: 40, rowCountQuality: 'exact', keys: { primary: ['id'], unique: [], foreign: [] } });
    expect(customers.freshnessAt).toMatch(/^\d{4}-/);
    expect(ds(catalog, 'orders').keys.primary).toEqual(['customer_id', 'id']);
    expect(ds(catalog, 'events').keys.primary).toEqual(['kind']);
    expect(ds(catalog, 'open_orders').rowCount).toBeNull();
    const types = Object.fromEntries([...customers.fields, ...ds(catalog, 'orders').fields].map((f) => [f.name, [f.logicalType, f.nullable]]));
    expect(types).toMatchObject({
      id: ['integer', false], email: ['string', false], status: ['string', false], created_at: ['timestamp', false], score: ['number', true],
      tags: ['array', false], amount: ['number', true], notes: ['string', true], day: ['date', false],
    });
    expect(field(catalog, 'customers', 'email')).toMatchObject({ comment: 'contact address', ordinal: 2 });
    expect(field(catalog, 'customers', 'email').stats).toBeUndefined();
  });

  it('computes scan-mode stats and top values', () => {
    const status = field(scan, 'orders', 'status');
    expect(status.stats).toMatchObject({ nullFraction: 0, distinctCount: 3, quality: 'exact' });
    expect(status.topValues).toEqual([{ v: 'cancelled', n: 40 }, { v: 'pending', n: 40 }, { v: 'shipped', n: 40 }]);
    const amount = field(scan, 'orders', 'amount');
    expect(amount.stats?.nullFraction).toBeCloseTo(12 / 120);
    expect(amount.range).toEqual({ min: 3.5, max: 416.5 });
    expect(field(scan, 'orders', 'notes').topValues).toBeNull();
    expect(field(scan, 'customers', 'created_at').range).toEqual({ min: '2024-01-01T10:00:00.000Z', max: '2024-01-28T10:00:00.000Z' });
    expect(field(scan, 'customers', 'status').topValues).toEqual([{ v: 'active', n: 30 }, { v: 'inactive', n: 10 }]);
    // 5000 rows over a 1000-row budget: SAMPLE clause, sampled quality, exact table count kept.
    const events = ds(scan, 'events');
    expect(events.rowCount).toBe(5000);
    const kind = events.fields.find((f) => f.name === 'kind')!;
    expect(kind.stats?.quality).toBe('sampled');
    expect(kind.rowCount).toBeLessThanOrEqual(1000);
    expect(kind.topValues?.map((t) => t.v).sort()).toEqual(['buy', 'click', 'view']);
  });

  it('reads usage from the query log, without literals or its own queries', () => {
    const orders = scan.usage.find((u) => u.dataset.name === 'orders');
    expect(orders?.dataset.namespace).toEqual(['shop']);
    expect(orders?.queries30d).toBe(3);
    expect(orders?.joins).toContainEqual({ with: { namespace: ['shop'], name: 'customers' }, on: [['customer_id', 'id']], count: 3 });
    expect(JSON.stringify(scan.usage)).not.toMatch(/shipped/);
  });

  it('measures join containment', async () => {
    const fk = await connector.joinEvidence({ left: { dataset: { namespace: ['shop'], name: 'orders' }, fields: ['customer_id'] }, right: { dataset: { namespace: ['shop'], name: 'customers' }, fields: ['id'] }, sampleSize: 1000, seed: 7 });
    expect(fk).toEqual({ containment: 1, sampleSize: 30, matched: 30, targetUniqueness: 1, quality: 'exact' });
    const back = await connector.joinEvidence({ left: { dataset: { namespace: ['shop'], name: 'customers' }, fields: ['id'] }, right: { dataset: { namespace: ['shop'], name: 'orders' }, fields: ['customer_id'] }, sampleSize: 10, seed: 7 });
    expect(back.sampleSize).toBe(10);
    expect(back.quality).toBe('sampled');
    expect(back.targetUniqueness).toBeCloseTo(30 / 120);
  });

  it('validates SQL without executing it', async () => {
    const ok = await connector.validateSql('SELECT o.id, c.email FROM shop.orders AS o JOIN shop.customers AS c ON c.id = o.customer_id', 5_000);
    expect(ok.status).toBe('pass');
    expect(ok.referenced.datasets).toEqual(['shop.customers', 'shop.orders']);
    expect(ok.referenced.fields).toEqual(expect.arrayContaining(['customers.email', 'orders.id']));
    expect(await connector.validateSql('SELEC 1', 5_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await connector.validateSql('SELECT 1; SELECT 2', 5_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await connector.validateSql('SELECT * FROM shop.nope', 5_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await connector.validateSql('SELECT nope FROM shop.orders', 5_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await connector.validateSql("SELECT id + 'x' FROM shop.orders", 5_000)).toMatchObject({ status: 'fail', errorClass: 'type' });
    // A sleeping query would take 3 s per block if it ran; EXPLAIN returns at once.
    const started = Date.now();
    expect((await connector.validateSql('SELECT sleepEachRow(3) FROM shop.orders', 5_000)).status).toBe('pass');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('works with the catalog-mode grants script', async () => {
    const script = connector.grantsScript('catalog').replace(':password', "'collectorpw'").replaceAll(':database', 'shop');
    for (const stmt of script.split(';').map((s) => s.replace(/--.*$/gm, '').trim()).filter(Boolean)) await admin(stmt);
    const limited = new ClickHouseConnector({ url, user: 'metadata_collector', password: 'collectorpw' });
    const report = await limited.test();
    expect(report).toMatchObject({ connected: true, features: { catalog: true, scan: false, usage: true } });
    expect(report.missingGrants).toEqual(['SELECT on included databases (scan mode, join evidence)']);
    const src = await limited.extract({ profile: 'scan', scanAllowed: true });
    expect(src.namespaces.map((n) => n.path)).toEqual([['shop']]);
    expect(ds(src, 'orders').fields.map((f) => f.name)).toEqual(['id', 'customer_id', 'status', 'amount', 'notes', 'day']);
    expect(ds(src, 'orders').keys.primary).toEqual(['customer_id', 'id']);
    // Without SELECT the scan fails per table and the catalog survives.
    expect(field(src, 'orders', 'status').topValues).toBeUndefined();
    expect(connector.grantsScript('scan')).toContain('GRANT SELECT ON :database.*');
    // A profile with readonly = 1 refuses every setting change; the connector drops them.
    await admin("CREATE USER strict IDENTIFIED BY 'strictpw' SETTINGS readonly = 1");
    await admin('GRANT SHOW TABLES, SHOW COLUMNS, SELECT ON shop.* TO strict');
    const strict = new ClickHouseConnector({ url, user: 'strict', password: 'strictpw' });
    expect((await strict.test()).features).toMatchObject({ catalog: true, scan: true });
    expect(ds(await strict.extract({ profile: 'scan', scanAllowed: true }), 'orders').rowCount).toBe(120);
  });
});
