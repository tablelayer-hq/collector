import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedshiftConnector } from '../src/redshift.ts';
import type { RawSource } from '../src/types.ts';

// THIS IS NOT REDSHIFT. No Redshift emulator exists, so the connector runs against
// postgres:16 with stand-ins: the schema `rs_standin` holds views and tables named
// like the Redshift system views the connector reads (SVV_ALL_SCHEMAS,
// SVV_ALL_TABLES, SVV_ALL_COLUMNS, SVV_TABLES, SVV_COLUMNS, SVV_TABLE_INFO,
// SVV_MV_INFO, SYS_QUERY_HISTORY, STL_QUERY), with only the columns the connector
// uses, and the database search_path puts it after pg_catalog as Redshift's
// pg_catalog would be. pg_namespace, pg_class, pg_constraint, pg_description and
// pg_user are the real Postgres catalogs, which Redshift shares in shape. Spectrum
// and datashare objects exist only as rows in the stand-ins. What this proves is
// the mapping from those columns to the contract, not Redshift's behaviour.

const STANDINS = `
CREATE SCHEMA rs_standin;

-- Stand-in for SVV_ALL_SCHEMAS: local schemas plus a Spectrum schema and a datashare database.
CREATE VIEW rs_standin.svv_all_schemas AS
  SELECT current_database()::varchar AS database_name, nspname::varchar AS schema_name, 'local'::varchar AS schema_type
  FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
  UNION ALL SELECT current_database(), 'spectrum', 'external'
  UNION ALL SELECT 'partner_share', 'sales', 'shared';

-- Stand-in for SVV_ALL_TABLES.
CREATE VIEW rs_standin.svv_all_tables AS
  SELECT current_database()::varchar AS database_name, n.nspname::varchar AS schema_name, c.relname::varchar AS table_name,
         (CASE WHEN c.relkind IN ('v', 'm') THEN 'VIEW' ELSE 'TABLE' END)::varchar AS table_type,
         obj_description(c.oid, 'pg_class')::varchar AS remarks
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'v', 'm', 'p') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT IN ('information_schema', 'rs_standin')
  UNION ALL SELECT current_database(), 'spectrum', 'clicks', 'EXTERNAL TABLE', 'Click stream in S3'
  UNION ALL SELECT 'partner_share', 'sales', 'deals', 'SHARED TABLE', NULL;

-- Stand-in for SVV_ALL_COLUMNS: Postgres columns plus Redshift-only types on the fake objects.
CREATE VIEW rs_standin.svv_all_columns AS
  SELECT table_catalog::varchar AS database_name, table_schema::varchar AS schema_name, table_name::varchar AS table_name,
         column_name::varchar AS column_name, ordinal_position::int AS ordinal_position, is_nullable::varchar AS is_nullable,
         data_type::varchar AS data_type, character_maximum_length::int AS character_maximum_length,
         numeric_precision::int AS numeric_precision, numeric_scale::int AS numeric_scale,
         col_description(format('%I.%I', table_schema, table_name)::regclass, ordinal_position::int)::varchar AS remarks
  FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema', 'rs_standin')
  UNION ALL VALUES
    (current_database()::varchar, 'spectrum'::varchar, 'clicks'::varchar, 'url'::varchar, 1, 'YES'::varchar, 'character varying'::varchar, 65535, NULL::int, NULL::int, NULL::varchar),
    (current_database(), 'spectrum', 'clicks', 'payload', 2, 'YES', 'super', NULL, NULL, NULL, NULL),
    ('partner_share', 'sales', 'deals', 'deal_id', 1, 'NO', 'integer', NULL, 32, 0, 'Producer key'),
    ('partner_share', 'sales', 'deals', 'territory', 2, 'YES', 'geometry', NULL, NULL, NULL, NULL);

-- Stand-ins for SVV_TABLES / SVV_COLUMNS, the fallback when SVV_ALL_* is missing (no remarks on tables).
CREATE VIEW rs_standin.svv_tables AS
  SELECT database_name AS table_catalog, schema_name AS table_schema, table_name, table_type FROM rs_standin.svv_all_tables WHERE database_name = current_database();
CREATE VIEW rs_standin.svv_columns AS
  SELECT database_name AS table_catalog, schema_name AS table_schema, table_name, column_name, ordinal_position, is_nullable,
         data_type, character_maximum_length, numeric_precision, numeric_scale, remarks
  FROM rs_standin.svv_all_columns WHERE database_name = current_database();

-- Stand-in for SVV_TABLE_INFO: like Redshift it omits empty tables. tbl_rows counts 5 extra
-- "deleted, not vacuumed" rows so the test sees estimated_visible_rows preferred.
CREATE VIEW rs_standin.svv_table_info AS
  SELECT current_database()::varchar AS "database", n.nspname::varchar AS "schema", c.oid::int AS table_id, c.relname::varchar AS "table",
         (c.reltuples + 5)::bigint AS tbl_rows, c.reltuples::bigint AS estimated_visible_rows, 1::bigint AS size, 0::numeric AS stats_off
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND c.reltuples > 0 AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema';

-- Stand-in for SVV_MV_INFO.
CREATE VIEW rs_standin.svv_mv_info AS
  SELECT current_database()::varchar AS database_name, schemaname::varchar AS schema_name, matviewname::char(128) AS name FROM pg_matviews;

-- Stand-ins for SYS_QUERY_HISTORY and STL_QUERY (STL pads char columns and escapes newlines as \\n).
CREATE TABLE rs_standin.sys_query_history (
  user_id int, query_id bigint, database_name varchar(128), query_type varchar(32), status varchar(32), start_time timestamp, query_text varchar(4000)
);
CREATE TABLE rs_standin.stl_query (
  userid int, query int, database char(32), querytxt char(4000), starttime timestamp, aborted int
);

ALTER DATABASE shop SET search_path = "$user", public, rs_standin;
`;

// Real tables with declared keys; Redshift would hold the same declarations unenforced.
const WAREHOUSE = `
CREATE SCHEMA core;
COMMENT ON SCHEMA core IS 'Curated sales tables';
CREATE TABLE core.customers (
  customer_id int PRIMARY KEY,
  email varchar(256) UNIQUE,
  region char(2) NOT NULL,
  created_at timestamp NOT NULL
);
COMMENT ON TABLE core.customers IS 'One row per customer';
COMMENT ON COLUMN core.customers.region IS 'Sales region code';
CREATE TABLE core.orders (
  order_id bigint PRIMARY KEY,
  customer_id int NOT NULL REFERENCES core.customers (customer_id),
  status varchar(20) NOT NULL,
  amount numeric(12,2),
  ordered_at timestamp without time zone NOT NULL,
  is_gift boolean,
  notes text
);
CREATE TABLE core.order_items (
  order_id bigint REFERENCES core.orders (order_id),
  line_no int,
  sku varchar(32),
  PRIMARY KEY (order_id, line_no)
);
CREATE TABLE core.shipments (
  shipment_id int PRIMARY KEY,
  item_line int NOT NULL,
  item_order bigint NOT NULL,
  -- Column order differs from the referenced key on purpose.
  FOREIGN KEY (item_order, item_line) REFERENCES core.order_items (order_id, line_no)
);
CREATE TABLE core.audit_log (id int, note varchar(100));
CREATE VIEW core.big_orders AS SELECT * FROM core.orders WHERE amount > 500;
CREATE MATERIALIZED VIEW core.daily_orders AS SELECT ordered_at::date AS day, count(*) AS n FROM core.orders GROUP BY 1;

INSERT INTO core.customers
  SELECT g, 'user' || g || '@example.test', (ARRAY['EU','US','AP'])[1 + g % 3], timestamp '2024-01-01' + g * interval '1 hour'
  FROM generate_series(1, 500) g;
-- 20 000 orders: more than the 10 000-row sample, so stats are sampled. 50 orders point at no customer
-- (the FK is dropped first: Redshift would accept them, since it does not enforce keys).
ALTER TABLE core.orders DROP CONSTRAINT orders_customer_id_fkey;
INSERT INTO core.orders
  SELECT g, CASE WHEN g <= 50 THEN 100000 + g ELSE 1 + g % 500 END,
         (ARRAY['completed','shipped','pending','cancelled','refunded'])[1 + g % 5],
         round((g % 1000)::numeric + 0.5, 2), timestamp '2024-03-01' + (g % 60) * interval '1 day',
         CASE WHEN g % 10 = 0 THEN NULL ELSE g % 2 = 0 END,
         CASE WHEN g % 4 = 0 THEN 'Leave at door ' || g END
  FROM generate_series(1, 20000) g;
ALTER TABLE core.orders ADD CONSTRAINT orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES core.customers (customer_id) NOT VALID;
INSERT INTO core.order_items SELECT g, 1, 'SKU-' || (g % 7) FROM generate_series(1, 2000) g;
INSERT INTO core.shipments SELECT g, 1, g FROM generate_series(1, 100) g;
REFRESH MATERIALIZED VIEW core.daily_orders;
ANALYZE;
`;

// Shared host: a unique name and the port bound to loopback only.
class LoopbackPostgres extends PostgreSqlContainer {
  constructor() {
    super('postgres:16-alpine');
    this.withName(`tbl-conn-redshift-${randomBytes(4).toString('hex')}`);
    this.hostConfig.PortBindings = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }] };
  }
}

let container: StartedPostgreSqlContainer;
let url: string;
let admin: pg.Client;

const history = (userExpr: string, text: string, opts: { days?: number; status?: string; type?: string } = {}) =>
  `INSERT INTO rs_standin.sys_query_history VALUES (${userExpr}, 1, 'shop', '${opts.type ?? 'SELECT'}', '${opts.status ?? 'success'}', now() - interval '${opts.days ?? 1} days', $q$${text}$q$)`;

beforeAll(async () => {
  container = await new LoopbackPostgres().withDatabase('shop').start();
  url = `${container.getConnectionUri()}?sslmode=disable`;
  admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  await admin.query(WAREHOUSE);
  await admin.query(STANDINS);
  await admin.query(`CREATE ROLE analyst LOGIN PASSWORD 'analyst'`);
  await admin.query(`CREATE ROLE no_grants LOGIN PASSWORD 'no_grants'`);
  const analyst = `(SELECT usesysid FROM pg_user WHERE usename = 'analyst')`;
  const self = `(SELECT usesysid FROM pg_user WHERE usename = current_user)`;
  for (const sql of [
    history(analyst, "select o.status, sum(o.amount) from core.orders o join core.customers c on o.customer_id = c.customer_id where c.region = 'EU' group by 1"),
    history(analyst, "select o.status, sum(o.amount) from core.orders o join core.customers c on o.customer_id = c.customer_id where c.region = 'US' group by 1"),
    history(analyst, 'select count(order_id) from core.orders where 42 = 42'),
    // Excluded: the collector's own query, too old, failed, not a SELECT.
    history(self, 'select count(*) from core.audit_log'),
    history(analyst, 'select count(*) from core.shipments', { days: 45 }),
    history(analyst, 'select count(*) from core.shipments', { status: 'failed' }),
    history(analyst, 'insert into core.audit_log select 1, note from core.shipments', { type: 'INSERT' }),
  ]) await admin.query(sql);
  await admin.query(
    `INSERT INTO rs_standin.stl_query VALUES
       (${analyst}, 1, 'shop', $q$select count(*)\\nfrom core.order_items i join core.orders o on i.order_id = o.order_id$q$, now() - interval '2 days', 0),
       (${analyst}, 2, 'shop', 'select count(*) from core.audit_log', now() - interval '2 days', 1)`,
  );
}, 180_000);

afterAll(async () => {
  await admin?.end();
  await container?.stop();
});

const ds = (src: RawSource, ns: string[], name: string) => {
  const d = src.datasets.find((x) => x.namespace.join('.') === ns.join('.') && x.name === name);
  expect(d, `${ns.join('.')}.${name}`).toBeDefined();
  return d!;
};

describe('redshift connector against Postgres stand-ins (not Redshift)', () => {
  it('extracts namespaces, kinds, keys, types, comments and row estimates in catalog mode', async () => {
    const c = new RedshiftConnector({ connectionString: url });
    try {
      const src = await c.extract({ profile: 'catalog', scanAllowed: false, include: [['shop', 'core'], ['shop', 'spectrum'], ['partner_share']] });
      expect(src.failedNamespaces).toEqual([]);
      expect(src.namespaces).toEqual([
        { path: ['partner_share', 'sales'], comment: null },
        { path: ['shop', 'core'], comment: 'Curated sales tables' },
        { path: ['shop', 'spectrum'], comment: null },
      ]);
      expect(src.lineage).toEqual([]);

      const kinds = Object.fromEntries(src.datasets.map((d) => [`${d.namespace.join('.')}.${d.name}`, d.kind]));
      expect(kinds).toEqual({
        'partner_share.sales.deals': 'table',
        'shop.core.audit_log': 'table',
        'shop.core.big_orders': 'view',
        'shop.core.customers': 'table',
        'shop.core.daily_orders': 'materialized_view',
        'shop.core.order_items': 'table',
        'shop.core.orders': 'table',
        'shop.core.shipments': 'table',
        'shop.spectrum.clicks': 'external',
      });

      const customers = ds(src, ['shop', 'core'], 'customers');
      expect(customers.comment).toBe('One row per customer');
      expect(customers.keys).toEqual({ primary: ['customer_id'], unique: [['email']], foreign: [] });
      expect(customers.rowCount).toBe(500);
      expect(customers.rowCountQuality).toBe('estimated');
      expect(customers.fields.map((f) => [f.name, f.nativeType, f.logicalType, f.nullable, f.comment])).toEqual([
        ['customer_id', 'integer', 'integer', false, null],
        ['email', 'character varying(256)', 'string', true, null],
        ['region', 'character(2)', 'string', false, 'Sales region code'],
        ['created_at', 'timestamp without time zone', 'timestamp', false, null],
      ]);
      expect(customers.fields.every((f) => f.stats === undefined && f.topValues === undefined)).toBe(true);

      const orders = ds(src, ['shop', 'core'], 'orders');
      expect(orders.keys.foreign).toEqual([{ fields: ['customer_id'], refNamespace: ['shop', 'core'], ref: 'customers', refFields: ['customer_id'] }]);
      expect(orders.fields.find((f) => f.name === 'amount')?.nativeType).toBe('numeric(12,2)');
      // estimated_visible_rows, not tbl_rows (which the stand-in inflates by 5).
      expect(orders.rowCount).toBe(20000);

      expect(ds(src, ['shop', 'core'], 'order_items').keys.primary).toEqual(['order_id', 'line_no']);
      expect(ds(src, ['shop', 'core'], 'shipments').keys.foreign).toEqual([
        { fields: ['item_order', 'item_line'], refNamespace: ['shop', 'core'], ref: 'order_items', refFields: ['order_id', 'line_no'] },
      ]);
      // Empty tables are missing from SVV_TABLE_INFO: unknown, not zero.
      const audit = ds(src, ['shop', 'core'], 'audit_log');
      expect([audit.rowCount, audit.rowCountQuality]).toEqual([null, null]);

      const clicks = ds(src, ['shop', 'spectrum'], 'clicks');
      expect(clicks.comment).toBe('Click stream in S3');
      expect(clicks.fields.map((f) => [f.nativeType, f.logicalType])).toEqual([
        ['character varying(65535)', 'string'],
        ['super', 'json'],
      ]);
      const deals = ds(src, ['partner_share', 'sales'], 'deals');
      expect(deals.rowCount).toBeNull();
      expect(deals.fields.map((f) => [f.name, f.nativeType, f.logicalType, f.nullable, f.comment])).toEqual([
        ['deal_id', 'integer', 'integer', false, 'Producer key'],
        ['territory', 'geometry', 'other', true, null],
      ]);
    } finally {
      await c.close();
    }
  }, 60_000);

  it('computes scan-mode statistics over a bounded sample', async () => {
    const c = new RedshiftConnector({ connectionString: url });
    try {
      const src = await c.extract({ profile: 'scan', scanAllowed: true, include: [['shop', 'core'], ['shop', 'spectrum'], ['partner_share']] });
      expect(src.failedNamespaces).toEqual([]);
      const orders = ds(src, ['shop', 'core'], 'orders');
      expect([orders.rowCount, orders.rowCountQuality]).toEqual([20000, 'exact']);
      const f = (name: string) => orders.fields.find((x) => x.name === name)!;

      const status = f('status');
      expect(status.stats?.quality).toBe('sampled');
      expect(status.stats?.distinctCount).toBe(5);
      expect(status.stats?.nullFraction).toBe(0);
      expect(status.topValues?.map((t) => t.v).sort()).toEqual(['cancelled', 'completed', 'pending', 'refunded', 'shipped']);
      // Sample counts scaled to the table: about 4 000 each.
      for (const t of status.topValues!) expect(t.n).toBeGreaterThan(3000), expect(t.n).toBeLessThan(5000);
      expect(status.stats?.avgLength).toBeGreaterThan(6);

      // Unique column: the Duj1 estimate recovers the table's distinct count from a half sample.
      expect(f('order_id').stats?.distinctCount).toBe(20000);
      expect(f('order_id').topValues).toBeUndefined();
      expect(f('order_id').range).toEqual({ min: expect.any(Number), max: expect.any(Number) });
      const cust = f('customer_id').stats!.distinctCount!;
      expect(cust).toBeGreaterThanOrEqual(500);
      expect(cust).toBeLessThan(600);

      const gift = f('is_gift');
      expect(gift.stats?.nullFraction).toBeGreaterThan(0.07);
      expect(gift.stats?.nullFraction).toBeLessThan(0.13);
      expect(gift.topValues?.map((t) => t.v).sort()).toEqual([false, true]);

      const notes = f('notes');
      expect(notes.stats?.nullFraction).toBeGreaterThan(0.7);
      expect(notes.stats?.nullFraction).toBeLessThan(0.8);
      expect(notes.topValues).toBeUndefined();
      expect(notes.range).toBeUndefined(); // string values never come back for ranges

      const ordered = f('ordered_at').range!;
      expect(ordered.min >= '2024-03-01T00:00:00.000Z' && ordered.max <= '2024-04-30T00:00:00.000Z').toBe(true);
      expect(String(ordered.min)).toMatch(/Z$/);

      // Below the sample size the statistics are exact.
      const customers = ds(src, ['shop', 'core'], 'customers');
      const region = customers.fields.find((x) => x.name === 'region')!;
      expect(region.stats).toEqual({ nullFraction: 0, distinctCount: 3, avgLength: 2, quality: 'exact' });
      expect(region.topValues).toEqual([
        { v: 'AP', n: 167 },
        { v: 'US', n: 167 },
        { v: 'EU', n: 166 },
      ]);
      expect(customers.fields.find((x) => x.name === 'created_at')!.range).toEqual({ min: '2024-01-01T01:00:00.000Z', max: '2024-01-21T20:00:00.000Z' });

      // Views, Spectrum and datashare tables are not scanned.
      for (const [ns, name] of [[['shop', 'core'], 'big_orders'], [['shop', 'spectrum'], 'clicks'], [['partner_share', 'sales'], 'deals']] as const) {
        expect(ds(src, [...ns], name).fields.every((x) => x.stats === undefined)).toBe(true);
      }
    } finally {
      await c.close();
    }
  }, 120_000);

  it('reads usage from SYS_QUERY_HISTORY, then STL_QUERY, by name only', async () => {
    const c = new RedshiftConnector({ connectionString: url });
    try {
      const src = await c.extract({ profile: 'catalog', scanAllowed: false, include: [['shop', 'core']] });
      const orders = src.usage.find((u) => u.dataset.name === 'orders')!;
      expect(orders.dataset.namespace).toEqual(['shop', 'core']);
      expect(orders.queries30d).toBe(3);
      expect(orders.joins).toEqual([{ with: { namespace: ['shop', 'core'], name: 'customers' }, on: [['customer_id', 'customer_id']], count: 2 }]);
      expect(orders.aggregates).toContainEqual({ fn: 'sum', field: 'amount', filterFields: ['region'], count: 2 });
      expect(orders.aggregates).toContainEqual({ fn: 'count', field: 'order_id', filterFields: [], count: 1 });
      expect(src.usage.map((u) => u.dataset.name).sort()).toEqual(['customers', 'orders']);
      expect(JSON.stringify(src.usage)).not.toMatch(/EU|US/);
    } finally {
      await c.close();
    }

    await admin.query('ALTER TABLE rs_standin.sys_query_history RENAME TO sys_query_history_off');
    const fallback = new RedshiftConnector({ connectionString: url });
    try {
      const src = await fallback.extract({ profile: 'catalog', scanAllowed: false, include: [['shop', 'core']] });
      const items = src.usage.find((u) => u.dataset.name === 'order_items')!;
      expect(items.queries30d).toBe(1);
      expect(items.joins).toEqual([{ with: { namespace: ['shop', 'core'], name: 'orders' }, on: [['order_id', 'order_id']], count: 1 }]);
      expect(src.usage.find((u) => u.dataset.name === 'audit_log')).toBeUndefined(); // aborted
    } finally {
      await fallback.close();
      await admin.query('ALTER TABLE rs_standin.sys_query_history_off RENAME TO sys_query_history');
    }
  }, 60_000);

  it('falls back to SVV_TABLES / SVV_COLUMNS and pg_description without SVV_ALL_*', async () => {
    await admin.query('ALTER VIEW rs_standin.svv_all_tables RENAME TO svv_all_tables_off');
    const c = new RedshiftConnector({ connectionString: url });
    try {
      const src = await c.extract({ profile: 'catalog', scanAllowed: false, include: [['shop', 'core']] });
      expect(src.namespaces).toEqual([{ path: ['shop', 'core'], comment: 'Curated sales tables' }]);
      const customers = ds(src, ['shop', 'core'], 'customers');
      expect(customers.comment).toBe('One row per customer'); // from pg_description
      expect(customers.keys.primary).toEqual(['customer_id']);
      expect(customers.fields.map((f) => f.nativeType)).toEqual(['integer', 'character varying(256)', 'character(2)', 'timestamp without time zone']);
    } finally {
      await c.close();
      await admin.query('ALTER VIEW rs_standin.svv_all_tables_off RENAME TO svv_all_tables');
    }
  }, 60_000);

  it('validates SQL with EXPLAIN in a read-only transaction and classifies errors', async () => {
    const c = new RedshiftConnector({ connectionString: url });
    const outsider = new RedshiftConnector({ connectionString: url.replace(/\/\/[^@]+@/, '//no_grants:no_grants@') });
    try {
      expect(await c.validateSql('select c.region, sum(o.amount) from core.orders o join core.customers c on o.customer_id = c.customer_id group by 1;', 5000)).toEqual({
        status: 'pass',
        referenced: { datasets: ['core.customers', 'core.orders'], fields: [] },
      });
      expect((await c.validateSql('selec 1', 5000)).errorClass).toBe('syntax');
      expect((await c.validateSql('select * from core.nope', 5000)).errorClass).toBe('unknown_object');
      expect((await c.validateSql('select nope from core.orders', 5000)).errorClass).toBe('unknown_object');
      expect((await c.validateSql("select 'x'::int from core.orders", 5000)).errorClass).toBe('type');
      expect((await outsider.validateSql('select * from core.orders', 5000)).errorClass).toBe('permission');
      // Two statements are refused; EXPLAIN of a DELETE plans it without running it.
      expect((await c.validateSql('select 1; drop table core.audit_log', 5000)).errorClass).toBe('syntax');
      expect((await c.validateSql('delete from core.orders', 5000)).status).toBe('pass');
      expect((await admin.query('SELECT count(*)::int AS n FROM core.orders')).rows[0].n).toBe(20000);
      expect((await admin.query(`SELECT to_regclass('core.audit_log') IS NOT NULL AS ok`)).rows[0].ok).toBe(true);
    } finally {
      await c.close();
      await outsider.close();
    }
  }, 60_000);

  it('measures join evidence, including composite keys', async () => {
    const c = new RedshiftConnector({ connectionString: url });
    try {
      const fk = await c.joinEvidence({
        left: { dataset: { namespace: ['shop', 'core'], name: 'orders' }, fields: ['customer_id'] },
        right: { dataset: { namespace: ['shop', 'core'], name: 'customers' }, fields: ['customer_id'] },
        sampleSize: 1000,
        seed: 7,
      });
      // 500 real customers plus 50 orphan ids.
      expect(fk).toEqual({ containment: 500 / 550, sampleSize: 550, matched: 500, targetUniqueness: 1, quality: 'exact' });
      const sampled = await c.joinEvidence({
        left: { dataset: { namespace: ['shop', 'core'], name: 'orders' }, fields: ['customer_id'] },
        right: { dataset: { namespace: ['shop', 'core'], name: 'customers' }, fields: ['customer_id'] },
        sampleSize: 100,
        seed: 7,
      });
      expect(sampled.quality).toBe('sampled');
      expect(sampled.sampleSize).toBe(100);
      const composite = await c.joinEvidence({
        left: { dataset: { namespace: ['shop', 'core'], name: 'shipments' }, fields: ['item_order', 'item_line'] },
        right: { dataset: { namespace: ['shop', 'core'], name: 'order_items' }, fields: ['order_id', 'line_no'] },
        sampleSize: 1000,
        seed: 1,
      });
      expect(composite).toMatchObject({ containment: 1, matched: 100, targetUniqueness: 1, quality: 'exact' });
    } finally {
      await c.close();
    }
  }, 60_000);

  it('reports access in test()', async () => {
    const c = new RedshiftConnector({ connectionString: url });
    const outsider = new RedshiftConnector({ connectionString: url.replace(/\/\/[^@]+@/, '//no_grants:no_grants@') });
    const offline = new RedshiftConnector({ connectionString: url.replace(/:(\d+)\//, ':1/') });
    try {
      expect(await c.test()).toEqual({ connected: true, features: { catalog: true, scan: true, usage: true, explain: true }, missingGrants: [] });
      const limited = await outsider.test();
      expect(limited.connected).toBe(true);
      expect(limited.features.scan).toBe(false);
      expect(limited.missingGrants).toContain('SELECT on included tables (scan mode, join evidence)');
      const down = await offline.test();
      expect(down.connected).toBe(false);
    } finally {
      await Promise.all([c.close(), outsider.close(), offline.close()]);
    }
  }, 60_000);
});
