import sql from 'mssql';
import { Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqlServerConnector, type RawSource, type SqlServerConfig } from '../src/index.ts';
import { LoopbackContainer } from './containers.ts';

let container: StartedTestContainer;
let base: Omit<SqlServerConfig, 'auth'>;
let connector: SqlServerConnector;
let catalog: RawSource;
let scan: RawSource;

const SA_PASSWORD = 'Collector-test-1';

const SEED = [
  'CREATE DATABASE shop',
  'ALTER DATABASE shop SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE, QUERY_CAPTURE_MODE = ALL)',
  'USE shop',
  'EXEC(\'CREATE SCHEMA sales\')',
  'EXEC(\'CREATE SCHEMA other\')',
  `CREATE TABLE sales.customers (
     id int NOT NULL CONSTRAINT pk_customers PRIMARY KEY,
     email nvarchar(200) NOT NULL CONSTRAINT uq_customers_email UNIQUE,
     status varchar(20) NOT NULL,
     active bit NOT NULL,
     created_at datetime2(0) NOT NULL,
     external_ref uniqueidentifier NULL
   )`,
  `CREATE TABLE sales.orders (
     id bigint NOT NULL PRIMARY KEY,
     customer_id int NOT NULL CONSTRAINT fk_orders_customer REFERENCES sales.customers(id),
     status varchar(20) NOT NULL,
     amount decimal(10,2) NULL,
     notes nvarchar(max) NULL,
     doc xml NULL
   )`,
  'CREATE UNIQUE INDEX ux_orders_customer_id ON sales.orders(customer_id, id)',
  "EXEC('CREATE VIEW sales.open_orders AS SELECT id, customer_id FROM sales.orders WHERE status = ''pending''')",
  'CREATE TABLE other.misc (id int PRIMARY KEY)',
  "EXEC sys.sp_addextendedproperty 'MS_Description', 'people who buy', 'SCHEMA', 'sales', 'TABLE', 'customers'",
  "EXEC sys.sp_addextendedproperty 'MS_Description', 'contact address', 'SCHEMA', 'sales', 'TABLE', 'customers', 'COLUMN', 'email'",
  "EXEC sys.sp_addextendedproperty 'MS_Description', 'what we sell to', 'SCHEMA', 'sales'",
];

let adminPool: sql.ConnectionPool;
const admin = async (text: string) => (await adminPool.request().batch(text)).recordset;

beforeAll(async () => {
  container = await new LoopbackContainer('mcr.microsoft.com/mssql/server:2022-latest', 'mssql')
    .withLoopbackPorts(1433)
    .withEnvironment({ ACCEPT_EULA: 'Y', MSSQL_SA_PASSWORD: SA_PASSWORD, MSSQL_PID: 'Developer' })
    .withResourcesQuota({ memory: 2, cpu: 2 })
    .withWaitStrategy(Wait.forLogMessage(/Recovery is complete/))
    .withStartupTimeout(240_000)
    .start();
  base = { host: '127.0.0.1', port: container.getMappedPort(1433), database: 'shop', trustServerCertificate: true, statementTimeoutMs: 30_000 };
  adminPool = await new sql.ConnectionPool({ server: '127.0.0.1', port: base.port!, user: 'sa', password: SA_PASSWORD, database: 'master', options: { trustServerCertificate: true }, requestTimeout: 60_000 }).connect();
  for (const s of SEED) await admin(s);
  const statuses = ['active', 'active', 'active', 'inactive'];
  const customers = Array.from({ length: 40 }, (_, i) => `(${i + 1}, N'user${i + 1}@example.test', '${statuses[i % 4]}', ${i % 2}, '2024-01-${String((i % 28) + 1).padStart(2, '0')}T10:00:00', ${i % 5 === 0 ? 'NULL' : 'NEWID()'})`);
  await admin(`USE shop; INSERT INTO sales.customers VALUES ${customers.join(', ')}`);
  const orders = Array.from({ length: 120 }, (_, i) => `(${i + 1}, ${(i % 30) + 1}, '${['pending', 'shipped', 'cancelled'][i % 3]}', ${i % 10 === 0 ? 'NULL' : (i * 3.5).toFixed(2)}, N'Leave at door ${i}', NULL)`);
  await admin(`USE shop; INSERT INTO sales.orders VALUES ${orders.join(', ')}`);
  await admin('USE shop; CREATE STATISTICS st_status ON sales.customers(status) WITH FULLSCAN; UPDATE STATISTICS sales.customers WITH FULLSCAN; UPDATE STATISTICS sales.orders WITH FULLSCAN');
  // Queries for Query Store, so usage has something to read.
  for (let i = 0; i < 3; i++) await admin("USE shop; SELECT c.email, SUM(o.amount) AS total FROM sales.orders o JOIN sales.customers c ON o.customer_id = c.id WHERE o.status = 'shipped' GROUP BY c.email");
  await admin('USE shop; EXEC sys.sp_query_store_flush_db');
  connector = new SqlServerConnector({ ...base, auth: { type: 'sql', user: 'sa', password: SA_PASSWORD } });
  catalog = await connector.extract({ profile: 'catalog', scanAllowed: false });
  scan = await connector.extract({ profile: 'scan', scanAllowed: true, include: [['shop', 'sales']] });
}, 360_000);

afterAll(async () => {
  await connector?.close();
  await adminPool?.close();
  await container?.stop();
});

const ds = (src: RawSource, name: string) => src.datasets.find((d) => d.name === name)!;

describe('SQL Server connector (real engine)', () => {
  it('reports features, and a wrong password as auth', async () => {
    const report = await connector.test();
    expect(report).toMatchObject({ connected: true, features: { catalog: true, scan: true, usage: true, explain: true }, missingGrants: [] });
    expect(report.warnings).toEqual(['TLS without certificate verification (trustServerCertificate: true); set it to false to verify the server']);
    const bad = new SqlServerConnector({ ...base, auth: { type: 'sql', user: 'sa', password: 'wrong' } });
    expect(await bad.test()).toMatchObject({ connected: false, errorClass: 'auth' });
    await bad.close();
    // The container's certificate is self-signed: verifying it fails, and no data is read.
    const verified = new SqlServerConnector({ ...base, trustServerCertificate: false, auth: { type: 'sql', user: 'sa', password: SA_PASSWORD } });
    expect((await verified.test()).connected).toBe(false);
    await verified.close();
  });

  it('lists namespaces as [database, schema] without system schemas, and honours include', () => {
    expect(catalog.namespaces).toEqual([{ path: ['shop', 'other'], comment: null }, { path: ['shop', 'sales'], comment: 'what we sell to' }]);
    expect(scan.namespaces.map((n) => n.path)).toEqual([['shop', 'sales']]);
    expect(catalog.failedNamespaces).toEqual([]);
  });

  it('reads datasets, keys, types and descriptions', () => {
    expect(catalog.datasets.map((d) => `${d.namespace.join('.')}.${d.name}:${d.kind}`).sort()).toEqual(['shop.other.misc:table', 'shop.sales.customers:table', 'shop.sales.open_orders:view', 'shop.sales.orders:table']);
    const customers = ds(catalog, 'customers');
    expect(customers.comment).toBe('people who buy');
    expect(customers.keys).toEqual({ primary: ['id'], unique: [['email']], foreign: [] });
    expect(customers.rowCount).toBe(40);
    expect(customers.rowCountQuality).toBe('estimated');
    const orders = ds(catalog, 'orders');
    expect(orders.keys.foreign).toEqual([{ fields: ['customer_id'], refNamespace: ['shop', 'sales'], ref: 'customers', refFields: ['id'] }]);
    expect(orders.keys.unique).toEqual([['customer_id', 'id']]);
    const types = Object.fromEntries([...customers.fields, ...orders.fields].map((f) => [f.name, [f.nativeType, f.logicalType]]));
    expect(types).toMatchObject({
      id: ['bigint', 'integer'],
      email: ['nvarchar(200)', 'string'],
      status: ['varchar(20)', 'string'],
      active: ['bit', 'boolean'],
      created_at: ['datetime2(0)', 'timestamp'],
      external_ref: ['uniqueidentifier', 'uuid'],
      amount: ['decimal(10,2)', 'number'],
      notes: ['nvarchar(max)', 'string'],
      doc: ['xml', 'other'],
    });
    expect(customers.fields.find((f) => f.name === 'email')).toMatchObject({ comment: 'contact address', nullable: false, ordinal: 2 });
    expect(orders.fields.find((f) => f.name === 'amount')?.nullable).toBe(true);
    expect(ds(catalog, 'open_orders').rowCount).toBeNull();
  });

  it('reads statistics histograms in catalog mode', () => {
    const status = ds(catalog, 'customers').fields.find((f) => f.name === 'status')!;
    expect(status.stats).toMatchObject({ nullFraction: 0, distinctCount: 2, quality: 'estimated' });
    expect(status.topValues).toEqual([{ v: 'active', n: 30 }, { v: 'inactive', n: 10 }]);
    const id = ds(catalog, 'customers').fields.find((f) => f.name === 'id')!;
    expect(id.range).toEqual({ min: 1, max: 40 });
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
    expect(orders.fields.find((f) => f.name === 'notes')?.topValues).toBeNull();
    expect(orders.fields.find((f) => f.name === 'doc')?.range).toBeNull();
    const customers = ds(scan, 'customers');
    expect(customers.fields.find((f) => f.name === 'created_at')?.range).toEqual({ min: '2024-01-01T10:00:00.000Z', max: '2024-01-28T10:00:00.000Z' });
    expect(customers.fields.find((f) => f.name === 'active')?.topValues).toEqual([{ v: false, n: 20 }, { v: true, n: 20 }]);
    expect(customers.fields.find((f) => f.name === 'external_ref')?.stats?.nullFraction).toBeCloseTo(8 / 40);
  });

  it('reads usage from Query Store, without literals', () => {
    const orders = scan.usage.find((u) => u.dataset.name === 'orders');
    expect(orders?.dataset.namespace).toEqual(['shop', 'sales']);
    expect(orders?.queries30d).toBeGreaterThanOrEqual(3);
    expect(orders?.joins).toContainEqual({ with: { namespace: ['shop', 'sales'], name: 'customers' }, on: [['customer_id', 'id']], count: expect.any(Number) });
    expect(JSON.stringify(scan.usage)).not.toMatch(/shipped/);
  });

  it('measures join containment', async () => {
    const fk = await connector.joinEvidence({ left: { dataset: { namespace: ['shop', 'sales'], name: 'orders' }, fields: ['customer_id'] }, right: { dataset: { namespace: ['shop', 'sales'], name: 'customers' }, fields: ['id'] }, sampleSize: 1000, seed: 7 });
    expect(fk).toEqual({ containment: 1, sampleSize: 30, matched: 30, targetUniqueness: 1, quality: 'exact' });
    const back = await connector.joinEvidence({ left: { dataset: { namespace: ['shop', 'sales'], name: 'customers' }, fields: ['id'] }, right: { dataset: { namespace: ['shop', 'sales'], name: 'orders' }, fields: ['customer_id'] }, sampleSize: 10, seed: 7 });
    expect(back.sampleSize).toBe(10);
    expect(back.quality).toBe('sampled');
    expect(back.targetUniqueness).toBeCloseTo(30 / 120);
  });

  it('validates SQL without executing it', async () => {
    const ok = await connector.validateSql('SELECT o.id, c.email FROM sales.orders o JOIN sales.customers c ON c.id = o.customer_id', 5_000);
    expect(ok.status).toBe('pass');
    expect(ok.referenced.datasets).toEqual(['sales.customers', 'sales.orders']);
    expect(ok.referenced.fields).toEqual(expect.arrayContaining(['customers.email', 'orders.id']));
    expect(await connector.validateSql('WITH x AS (SELECT id FROM sales.orders) SELECT COUNT(*) FROM x', 5_000)).toMatchObject({ status: 'pass' });
    expect(await connector.validateSql('SELEC 1', 5_000)).toMatchObject({ status: 'fail', errorClass: 'permission' });
    expect(await connector.validateSql('SELECT FROM WHERE', 5_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await connector.validateSql('SELECT 1; SELECT 2', 5_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await connector.validateSql('SELECT 1; DELETE FROM sales.orders', 5_000)).toMatchObject({ status: 'fail' });
    expect(await connector.validateSql('SELECT * FROM sales.nope', 5_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await connector.validateSql('SELECT nope FROM sales.orders', 5_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await connector.validateSql('DELETE FROM sales.orders', 5_000)).toMatchObject({ status: 'fail', errorClass: 'permission' });
    // Nothing ran: every order is still there, and the session is back to running queries.
    const after = await connector.extract({ profile: 'scan', scanAllowed: true, include: [['shop', 'sales']] });
    expect(ds(after, 'orders').rowCount).toBe(120);
    expect((await connector.validateSql('SELECT id FROM sales.orders', 5_000)).status).toBe('pass');
  });

  it('never runs a statement when validations overlap', async () => {
    await admin('USE shop; INSERT INTO other.misc VALUES (1)');
    // One validation's SHOWPLAN OFF must not leave another's statement to run for real.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        new Promise((r) => setTimeout(r, i * 2)).then(() => connector.validateSql(i % 2 ? 'SELECT id FROM sales.orders' : 'SELECT 1; DELETE FROM other.misc', 5_000)),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array.from({ length: 20 }, (_, i) => (i % 2 ? 'pass' : 'fail')));
    expect(await admin('USE shop; SELECT COUNT(*) AS n FROM other.misc')).toEqual([{ n: 1 }]);
  });

  it('works with the catalog-mode grants script', async () => {
    const script = connector.grantsScript('catalog').replaceAll(':password', "'Collector-pw-2'").replaceAll(':schema', 'sales');
    await admin(`USE shop; ${script}`);
    const limited = new SqlServerConnector({ ...base, auth: { type: 'sql', user: 'metadata_collector', password: 'Collector-pw-2' } });
    try {
      const report = await limited.test();
      expect(report).toMatchObject({ connected: true, features: { catalog: true, scan: false, usage: true, explain: false } });
      expect(report.missingGrants).toEqual(['SELECT on included schemas (scan mode, join evidence, SQL validation)']);
      const src = await limited.extract({ profile: 'catalog', scanAllowed: false });
      expect(src.namespaces.map((n) => n.path)).toEqual([['shop', 'sales']]);
      const orders = ds(src, 'orders');
      expect(orders.fields.map((f) => f.name)).toEqual(['id', 'customer_id', 'status', 'amount', 'notes', 'doc']);
      expect(orders.keys.foreign).toHaveLength(1);
      expect(orders.rowCount).toBe(120);
      // Without SELECT no histogram is readable and no row value is read.
      expect(src.datasets.flatMap((d) => d.fields).some((f) => f.topValues?.length)).toBe(false);
      // SHOWPLAN checks SELECT on the table even though nothing runs.
      expect(await limited.validateSql('SELECT id FROM sales.orders', 5_000)).toMatchObject({ status: 'fail', errorClass: 'permission' });
    } finally {
      await limited.close();
    }
    expect(connector.grantsScript('scan')).toContain('GRANT SELECT ON SCHEMA:::schema');
  });
});
