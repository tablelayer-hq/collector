import mysql from 'mysql2/promise';
import { Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MySqlConnector, mysqlOptions, type RawSource } from '../src/index.ts';
import { LoopbackContainer } from './containers.ts';

let container: StartedTestContainer;
let rootUrl: string;
let base: string;
let connector: MySqlConnector;
let catalog: RawSource;
let scan: RawSource;

const SEED = `
CREATE DATABASE shop;
CREATE DATABASE other;
CREATE TABLE shop.customers (
  id INT PRIMARY KEY,
  email VARCHAR(200) NOT NULL UNIQUE COMMENT 'contact address',
  status VARCHAR(20) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL
) COMMENT 'people who buy';
CREATE TABLE shop.orders (
  id BIGINT PRIMARY KEY,
  customer_id INT NOT NULL,
  status ENUM('pending','shipped','cancelled') NOT NULL,
  amount DECIMAL(10,2),
  notes TEXT,
  payload JSON,
  CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES shop.customers(id)
);
CREATE VIEW shop.open_orders AS SELECT id, customer_id FROM shop.orders WHERE status = 'pending';
CREATE TABLE other.misc (id INT PRIMARY KEY);
`;

beforeAll(async () => {
  container = await new LoopbackContainer('mysql:8.4', 'mysql')
    .withLoopbackPorts(3306)
    .withEnvironment({ MYSQL_ROOT_PASSWORD: 'rootpw' })
    .withResourcesQuota({ memory: 1, cpu: 1 })
    .withWaitStrategy(Wait.forLogMessage(/ready for connections.*port: 3306/))
    .withStartupTimeout(180_000)
    .start();
  base = `mysql://%s@127.0.0.1:${container.getMappedPort(3306)}/`;
  rootUrl = base.replace('%s', 'root:rootpw');
  const admin = await mysql.createConnection({ uri: rootUrl, multipleStatements: true });
  await admin.query(SEED);
  const customers = Array.from({ length: 40 }, (_, i) => [i + 1, `user${i + 1}@example.test`, i % 4 === 0 ? 'inactive' : 'active', i % 2, `2024-01-${String((i % 28) + 1).padStart(2, '0')} 10:00:00`]);
  await admin.query('INSERT INTO shop.customers VALUES ?', [customers]);
  const orders = Array.from({ length: 120 }, (_, i) => [i + 1, (i % 30) + 1, ['pending', 'shipped', 'cancelled'][i % 3], i % 10 === 0 ? null : (i * 3.5).toFixed(2), `Leave at door ${i}`, JSON.stringify({ n: i })]);
  await admin.query('INSERT INTO shop.orders VALUES ?', [orders]);
  await admin.query('ANALYZE TABLE shop.customers, shop.orders');
  await admin.query('ANALYZE TABLE shop.customers UPDATE HISTOGRAM ON status WITH 16 BUCKETS');
  // A query for the digest table, so usage has something to read.
  for (let i = 0; i < 3; i++) await admin.query("SELECT c.email, SUM(o.amount) FROM shop.orders o JOIN shop.customers c ON o.customer_id = c.id WHERE o.status = 'shipped' GROUP BY c.email");
  await admin.end();
  connector = new MySqlConnector({ connectionString: rootUrl, statementTimeoutMs: 20_000 });
  catalog = await connector.extract({ profile: 'catalog', scanAllowed: false });
  scan = await connector.extract({ profile: 'scan', scanAllowed: true, include: [['shop']] });
}, 240_000);

afterAll(async () => {
  await connector?.close();
  await container?.stop();
});

const ds = (src: RawSource, name: string) => src.datasets.find((d) => d.name === name)!;

describe('MySQL connector (real engine)', () => {
  it('parses ssl=true out of the URI', () => {
    expect(mysqlOptions('mysql://u:p@db.internal:3306/?ssl=true')).toEqual({ uri: 'mysql://u:p@db.internal:3306/', ssl: { rejectUnauthorized: true } });
    expect(mysqlOptions('mysql://u:p@127.0.0.1:3306/shop')).toEqual({ uri: 'mysql://u:p@127.0.0.1:3306/shop' });
  });

  it('reports features', async () => {
    const report = await connector.test();
    expect(report).toMatchObject({ connected: true, features: { catalog: true, scan: true, usage: true, explain: true }, missingGrants: [] });
    // A wrong password is a refused login (auth), not a missing privilege.
    const bad = new MySqlConnector({ connectionString: base.replace('%s', 'root:wrong') });
    expect(await bad.test()).toMatchObject({ connected: false, errorClass: 'auth' });
    await bad.close();
  });

  it('lists namespaces without system schemas and honours include', () => {
    expect(catalog.namespaces.map((n) => n.path)).toEqual([['other'], ['shop']]);
    expect(scan.namespaces.map((n) => n.path)).toEqual([['shop']]);
    expect(catalog.failedNamespaces).toEqual([]);
  });

  it('reads datasets, keys, types and comments', () => {
    expect(catalog.datasets.map((d) => `${d.namespace.join('.')}.${d.name}:${d.kind}`).sort()).toEqual(['other.misc:table', 'shop.customers:table', 'shop.open_orders:view', 'shop.orders:table']);
    const customers = ds(catalog, 'customers');
    expect(customers.comment).toBe('people who buy');
    expect(customers.keys).toEqual({ primary: ['id'], unique: [['email']], foreign: [] });
    expect(customers.rowCount).toBe(40);
    expect(customers.rowCountQuality).toBe('estimated');
    const orders = ds(catalog, 'orders');
    expect(orders.keys.foreign).toEqual([{ fields: ['customer_id'], refNamespace: ['shop'], ref: 'customers', refFields: ['id'] }]);
    const types = Object.fromEntries([...customers.fields, ...orders.fields].map((f) => [f.name, f.logicalType]));
    expect(types).toMatchObject({ id: 'integer', email: 'string', active: 'boolean', created_at: 'timestamp', status: 'string', amount: 'number', notes: 'string', payload: 'json' });
    expect(customers.fields.find((f) => f.name === 'email')).toMatchObject({ comment: 'contact address', nullable: false, ordinal: 2 });
    expect(orders.fields.find((f) => f.name === 'amount')?.nullable).toBe(true);
    expect(ds(catalog, 'open_orders').rowCount).toBeNull();
  });

  it('reads index cardinality and histograms in catalog mode', () => {
    const customers = ds(catalog, 'customers');
    expect(customers.fields.find((f) => f.name === 'email')?.stats).toMatchObject({ distinctCount: 40, quality: 'estimated' });
    const status = customers.fields.find((f) => f.name === 'status')!;
    expect(status.topValues?.map((t) => t.v)).toEqual(['active', 'inactive']);
    expect(status.topValues?.[0]?.n).toBe(30);
  });

  it('computes scan-mode stats and top values', () => {
    const orders = ds(scan, 'orders');
    expect(orders.rowCount).toBe(120);
    expect(orders.rowCountQuality).toBe('exact');
    const status = orders.fields.find((f) => f.name === 'status')!;
    expect(status.stats).toMatchObject({ nullFraction: 0, distinctCount: 3, quality: 'exact' });
    expect(status.topValues).toEqual([{ v: 'cancelled', n: 40 }, { v: 'pending', n: 40 }, { v: 'shipped', n: 40 }]);
    const amount = orders.fields.find((f) => f.name === 'amount')!;
    expect(amount.stats?.nullFraction).toBeCloseTo(12 / 120);
    expect(amount.range).toEqual({ min: 3.5, max: 416.5 });
    // 120 distinct notes: over the top-values limit.
    expect(orders.fields.find((f) => f.name === 'notes')?.topValues).toBeNull();
    const created = ds(scan, 'customers').fields.find((f) => f.name === 'created_at')!;
    expect(created.range).toEqual({ min: '2024-01-01T10:00:00.000Z', max: '2024-01-28T10:00:00.000Z' });
  });

  it('reads usage from statement digests', () => {
    const orders = scan.usage.find((u) => u.dataset.name === 'orders');
    expect(orders?.dataset.namespace).toEqual(['shop']);
    expect(orders?.queries30d).toBeGreaterThanOrEqual(3);
    expect(orders?.joins).toContainEqual({ with: { namespace: ['shop'], name: 'customers' }, on: [['customer_id', 'id']], count: expect.any(Number) });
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
    const ok = await connector.validateSql('SELECT o.id, c.email FROM shop.orders o JOIN shop.customers c ON c.id = o.customer_id', 5_000);
    expect(ok.status).toBe('pass');
    expect(ok.referenced.datasets).toEqual(['shop.customers', 'shop.orders']);
    expect(ok.referenced.fields).toEqual(expect.arrayContaining(['customers.email', 'orders.id']));
    expect(await connector.validateSql('SELEC 1', 5_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await connector.validateSql('SELECT 1; SELECT 2', 5_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await connector.validateSql('SELECT * FROM shop.nope', 5_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await connector.validateSql('SELECT nope FROM shop.orders', 5_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    // A write is refused by the read-only transaction even under EXPLAIN; nothing changes.
    expect(await connector.validateSql('DELETE FROM shop.orders', 5_000)).toMatchObject({ status: 'fail', errorClass: 'permission' });
    const after = await connector.extract({ profile: 'scan', scanAllowed: true, include: [['shop']] });
    expect(ds(after, 'orders').rowCount).toBe(120);
  });

  it('works with the catalog-mode grants script', async () => {
    const script = connector.grantsScript('catalog').replace(':password', "'collectorpw'").replaceAll(':schema', 'shop');
    const admin = await mysql.createConnection({ uri: rootUrl, multipleStatements: true });
    await admin.query(script);
    await admin.end();
    const limited = new MySqlConnector({ connectionString: base.replace('%s', 'metadata_collector:collectorpw') });
    try {
      const report = await limited.test();
      expect(report).toMatchObject({ connected: true, features: { catalog: true, scan: false, usage: true } });
      expect(report.missingGrants).toEqual(['SELECT on included schemas (scan mode, join evidence)']);
      const src = await limited.extract({ profile: 'catalog', scanAllowed: false });
      expect(src.namespaces.map((n) => n.path)).toEqual([['shop']]);
      const orders = ds(src, 'orders');
      expect(orders.fields.map((f) => f.name)).toEqual(['id', 'customer_id', 'status', 'amount', 'notes', 'payload']);
      expect(orders.keys.foreign).toHaveLength(1);
      expect(src.datasets.flatMap((d) => d.fields).some((f) => f.topValues?.length)).toBe(true);
    } finally {
      await limited.close();
    }
    expect(connector.grantsScript('scan')).toContain('GRANT SELECT ON :schema.*');
  });
});
