import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DatabricksConnector, EXPORT_MARKER, readMetricViewYaml, readMetricViews, referencedFromExplain } from '../src/index.ts';

// Databricks through a fake SQL Statement Execution API: statements answered by
// pattern, one that stays RUNNING for a poll, a chunked result, OAuth M2M, and
// failures with Databricks error classes. No real warehouse is involved.

type Answer = { cols: string[]; rows: Array<Array<string | null>> } | { error: string; code?: string };

function fakeWarehouse(answer: (sql: string) => Answer, log: { sql: string[]; auth: string[]; polls: number }): typeof fetch {
  const results = new Map<string, Answer>();
  let n = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const done = (id: string, a: Answer) =>
    'error' in a
      ? { statement_id: id, status: { state: 'FAILED', error: { error_code: a.code ?? 'BAD_REQUEST', message: a.error } } }
      : {
          statement_id: id,
          status: { state: 'SUCCEEDED' },
          manifest: { schema: { columns: a.cols.map((name) => ({ name })) } },
          // Results longer than two rows come in two chunks.
          result: a.rows.length > 2 ? { data_array: a.rows.slice(0, 2), next_chunk_internal_link: `/api/2.0/sql/statements/${id}/result/chunks/1` } : { data_array: a.rows },
        };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    log.auth.push(new Headers(init?.headers).get('authorization') ?? '');
    if (url.pathname === '/oidc/v1/token') return json({ access_token: 'm2m-token', expires_in: 3600 });
    if (url.pathname === '/api/2.0/sql/statements' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { statement: string; warehouse_id: string };
      expect(body.warehouse_id).toBe('wh1');
      log.sql.push(body.statement);
      const id = `st${++n}`;
      const a = answer(body.statement);
      results.set(id, a);
      // The current_user probe stays RUNNING once, so the client has to poll.
      if (/current_user/.test(body.statement)) return json({ statement_id: id, status: { state: 'RUNNING' } });
      return json(done(id, a));
    }
    const chunk = /\/statements\/(\w+)\/result\/chunks\/1$/.exec(url.pathname);
    if (chunk) {
      const a = results.get(chunk[1]!)!;
      return json({ data_array: 'rows' in a ? a.rows.slice(2) : [] });
    }
    const poll = /\/statements\/(\w+)$/.exec(url.pathname);
    if (poll) {
      log.polls++;
      return json(done(poll[1]!, results.get(poll[1]!)!));
    }
    return json({ error_code: 'NOT_FOUND', message: url.pathname }, 404);
  }) as typeof fetch;
}

const metricViewYaml = `version: 0.1
source: main.shop.orders
filter: status <> 'cancelled'
joins:
  - name: customers
    source: main.shop.customers
    on: source.customer_id = customers.customer_id
measures:
  - name: Revenue
    expr: SUM(amount)
`;

function shop(sql: string): Answer {
  if (/current_user/.test(sql)) return { cols: ['u'], rows: [['collector@example.test']] };
  if (/FROM system\.information_schema\.schemata/.test(sql)) return { cols: ['catalog_name', 'schema_name', 'comment'], rows: [['main', 'shop', 'Shop data'], ['main', 'scratch', null]] };
  if (/FROM system\.information_schema\.tables WHERE/.test(sql))
    return {
      cols: ['table_name', 'table_type', 'comment', 'last_altered'],
      rows: [
        ['customers', 'MANAGED', 'One row per customer', '2026-12-01T10:00:00.000Z'],
        ['order_metrics', 'METRIC_VIEW', null, null],
        ['orders', 'MANAGED', null, '2026-12-02T10:00:00.000Z'],
      ],
    };
  if (/FROM system\.information_schema\.columns/.test(sql))
    return {
      cols: ['table_name', 'column_name', 'ordinal_position', 'full_data_type', 'is_nullable', 'comment'],
      rows: [
        ['customers', 'customer_id', '0', 'bigint', 'NO', null],
        ['customers', 'segment', '1', 'string', 'YES', null],
        ['orders', 'order_id', '0', 'bigint', 'NO', null],
        ['orders', 'customer_id', '1', 'bigint', 'YES', null],
        ['orders', 'amount', '2', 'decimal(12,2)', 'YES', null],
        ['orders', 'status', '3', 'string', 'YES', null],
      ],
    };
  if (/FROM system\.information_schema\.table_constraints/.test(sql))
    return {
      cols: ['table_name', 'constraint_name', 'constraint_type', 'column_name', 'ordinal_position', 'ref_catalog', 'ref_schema', 'ref_constraint'],
      rows: [
        ['customers', 'customers_pk', 'PRIMARY KEY', 'customer_id', '0', null, null, null],
        ['orders', 'orders_pk', 'PRIMARY KEY', 'order_id', '0', null, null, null],
        ['orders', 'orders_customer_fk', 'FOREIGN KEY', 'customer_id', '0', 'main', 'shop', 'customers_pk'],
      ],
    };
  if (/FROM system\.information_schema\.key_column_usage/.test(sql)) return { cols: ['constraint_catalog', 'constraint_schema', 'constraint_name', 'table_name', 'column_name'], rows: [['main', 'shop', 'customers_pk', 'customers', 'customer_id']] };
  if (/FROM system\.information_schema\.views/.test(sql)) return { cols: ['table_name', 'view_definition'], rows: [['order_metrics', metricViewYaml]] };
  if (/^SELECT count\(\*\) AS n FROM `main`\.`shop`\.`orders`$/.test(sql)) return { cols: ['n'], rows: [['250000']] };
  if (/^SELECT count\(\*\) AS n FROM/.test(sql)) return { cols: ['n'], rows: [['40']] };
  if (/^SELECT count\(\*\) AS total, /.test(sql)) {
    const cols = ['total', ...[0, 1, 2, 3].flatMap((i) => [`n${i}`, `d${i}`, `l${i}`, `lo${i}`, `hi${i}`])];
    return { cols, rows: [['1000', '0', '1000', '6', '1', '9999', '10', '900', '3', '1', '40', '0', '800', '5', '1.00', '99.00', '0', '3', '7', 'cancelled', 'shipped']] };
  }
  if (/GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 51/.test(sql)) return { cols: ['v', 'n'], rows: [['completed', '700'], ['shipped', '200'], ['cancelled', '100']] };
  if (/system\.access\.table_lineage/.test(sql)) return { cols: ['s', 't'], rows: [['main.shop.orders', 'main.shop.customers'], ['main.raw.x', 'main.shop.orders']] };
  if (/system\.query\.history/.test(sql)) return { cols: ['q', 'n'], rows: [['SELECT sum(o.amount) FROM main.shop.orders o JOIN main.shop.customers c ON o.customer_id = c.customer_id', '12']] };
  return { error: `[TABLE_OR_VIEW_NOT_FOUND] unexpected: ${sql.slice(0, 60)}`, code: 'BAD_REQUEST' };
}

describe('Databricks connector', () => {
  it('extracts Unity Catalog metadata, keys, sampled statistics, lineage, usage and metric views', async () => {
    const log = { sql: [] as string[], auth: [] as string[], polls: 0 };
    const c = new DatabricksConnector({ host: 'https://dbc-1.cloud.databricks.com', warehouseId: 'wh1', auth: { type: 'token', token: 'pat' }, sampleRows: 1000, fetch: fakeWarehouse(shop, log) });
    const raw = await c.extract({ profile: 'catalog', scanAllowed: true, include: [['main', 'shop']] });
    expect(log.sql[0]).toMatch(/catalog_name IN \('main'\)/);
    expect(raw.namespaces).toEqual([{ path: ['main', 'shop'], comment: 'Shop data' }]);
    expect(raw.datasets.map((d) => d.name)).toEqual(['customers', 'orders']);
    const orders = raw.datasets.find((d) => d.name === 'orders')!;
    expect(orders.keys).toEqual({ primary: ['order_id'], unique: [], foreign: [{ fields: ['customer_id'], refNamespace: ['main', 'shop'], ref: 'customers', refFields: ['customer_id'] }] });
    expect(orders.fields.map((f) => [f.name, f.ordinal, f.logicalType])).toEqual([['order_id', 1, 'integer'], ['customer_id', 2, 'integer'], ['amount', 3, 'number'], ['status', 4, 'string']]);
    // 250000 rows, more than the sample: exact count, sampled column statistics.
    expect(orders.rowCount).toBe(250000);
    expect(log.sql.some((s) => /TABLESAMPLE \(1000 ROWS\) REPEATABLE \(42\)/.test(s))).toBe(true);
    const status = orders.fields.find((f) => f.name === 'status')!;
    expect(status.stats).toMatchObject({ nullFraction: 0, distinctCount: 3, quality: 'sampled' });
    expect(status.topValues).toEqual([{ v: 'completed', n: 700 }, { v: 'shipped', n: 200 }, { v: 'cancelled', n: 100 }]);
    expect(raw.lineage).toEqual([{ from: { namespace: ['main', 'shop'], name: 'orders' }, to: { namespace: ['main', 'shop'], name: 'customers' }, via: 'query_log', fields: [] }]);
    expect(raw.usage.find((u) => u.dataset.name === 'orders')?.joins).toEqual([{ with: { namespace: ['main', 'shop'], name: 'customers' }, on: [['customer_id', 'customer_id']], count: 12 }]);
    expect(raw.artifacts.find((a) => a.name === 'Revenue')?.sql).toBe("SELECT SUM(amount) FROM shop.orders WHERE status <> 'cancelled'");
    expect(log.auth.every((a) => a === 'Bearer pat')).toBe(true);
  });

  it('polls running statements, follows result chunks and uses OAuth for a service principal', async () => {
    const log = { sql: [] as string[], auth: [] as string[], polls: 0 };
    const c = new DatabricksConnector({ host: 'https://dbc-1.cloud.databricks.com/', warehouseId: 'wh1', auth: { type: 'oauth', clientId: 'sp', clientSecret: 's' }, fetch: fakeWarehouse(shop, log) });
    expect(await c.query('SELECT current_user() AS u')).toEqual([{ u: 'collector@example.test' }]);
    expect(log.polls).toBe(1);
    expect(log.auth[0]).toBe(`Basic ${Buffer.from('sp:s').toString('base64')}`);
    expect(log.auth.slice(1).every((a) => a === 'Bearer m2m-token')).toBe(true);
    const cols = await c.query('SELECT 1 FROM system.information_schema.columns');
    expect(cols).toHaveLength(6); // two inline rows plus a second chunk
  });

  it('validates SQL with EXPLAIN and classifies failures', async () => {
    const answer = (sql: string): Answer => {
      if (/EXPLAIN EXTENDED SELECT sum\(amount\) FROM main\.shop\.orders$/.test(sql)) return { cols: ['plan'], rows: [['== Analyzed Logical Plan ==\nAggregate [sum(amount#3)]\n+- Relation main.shop.orders[order_id#1L,amount#3] parquet']] };
      if (/missing/.test(sql)) return { cols: ['plan'], rows: [['Error occurred during query planning: \n[TABLE_OR_VIEW_NOT_FOUND] The table or view `missing` cannot be found.']] };
      return { error: '[PARSE_SYNTAX_ERROR] Syntax error at or near "FORM"', code: 'BAD_REQUEST' };
    };
    const c = new DatabricksConnector({ host: 'https://dbc-1.cloud.databricks.com', warehouseId: 'wh1', auth: { type: 'token', token: 'pat' }, fetch: fakeWarehouse(answer, { sql: [], auth: [], polls: 0 }) });
    expect(await c.validateSql('SELECT sum(amount) FROM main.shop.orders;', 10_000)).toEqual({ status: 'pass', referenced: { datasets: ['shop.orders'], fields: ['orders.amount', 'orders.order_id'] } });
    expect(await c.validateSql('SELECT 1 FROM missing', 10_000)).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
    expect(await c.validateSql('SELECT 1 FORM t', 10_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(await c.validateSql('SELECT 1; DROP TABLE t', 10_000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
    expect(referencedFromExplain('Relation `main`.`shop`.`t`[a#1] delta')).toEqual({ datasets: ['shop.t'], fields: ['t.a'] });
  });

  it('refuses a plain-HTTP workspace host', () => {
    expect(() => new DatabricksConnector({ host: 'http://dbc-1.cloud.databricks.com', warehouseId: 'wh1', auth: { type: 'token', token: 'x' } })).toThrow(/https/);
  });
});

describe('metric views', () => {
  it('turns measures into SQL: global filter, FILTER clauses, MEASURE() references, joins', async () => {
    const r = await readMetricViews({ dir: fileURLToPath(new URL('../../../fixtures/demo-warehouse/metric_views/', import.meta.url)) });
    const sql = (name: string) => r.artifacts.find((a) => a.name === name)?.sql;
    expect(sql('Gross revenue')).toBe("SELECT SUM(gross_amount) FROM core.orders WHERE status <> 'cancelled'");
    expect(sql('Refunded orders')).toBe("SELECT COUNT(1) FROM core.orders WHERE status <> 'cancelled' AND status = 'refunded'");
    expect(sql('Average order value')).toBe("SELECT (SUM(gross_amount)) / COUNT(DISTINCT order_id) FROM core.orders WHERE status <> 'cancelled'");
    expect(sql('Enterprise revenue')).toBe("SELECT SUM(gross_amount) FILTER (WHERE customers.segment = 'enterprise') FROM core.orders AS source JOIN core.customers AS customers ON source.customer_id = customers.customer_id WHERE status <> 'cancelled'");
    expect(r.artifacts.find((a) => a.path.endsWith('#joins'))?.joins).toEqual([{ left: { namespace: ['core'], name: 'orders' }, right: { namespace: ['core'], name: 'customers' }, on: [['customer_id', 'customer_id']] }]);
    expect(r.warnings).toEqual([]);
  });

  it('skips measures over a SQL source and reports them', () => {
    const r = readMetricViewYaml('source: SELECT * FROM a\nmeasures:\n  - name: n\n    expr: COUNT(1)\n', { path: 'x' });
    expect(r.artifacts).toEqual([]);
    expect(r.warnings[0]).toMatch(/1 measure/);
  });
});

describe('publishing metric views', () => {
  const yaml = 'version: 1.1\nsource: main.shop.orders\nmeasures:\n  - name: revenue\n    expr: SUM(amount)';
  const target = { catalog: 'main', schema: 'certified' };
  const warehouse = (existing: Array<Array<string | null>>, log: { sql: string[]; auth: string[]; polls: number }) =>
    fakeWarehouse((sql) => (/information_schema\.tables/.test(sql) ? { cols: ['table_type', 'comment'], rows: existing } : /^CREATE OR REPLACE VIEW/.test(sql) ? { cols: [], rows: [] } : { error: 'unexpected' }), log);

  it('creates a view in the configured schema with the export marker in its comment', async () => {
    const log = { sql: [] as string[], auth: [] as string[], polls: 0 };
    const c = new DatabricksConnector({ host: 'https://dbc-1.cloud.databricks.com', warehouseId: 'wh1', auth: { type: 'token', token: 'pat' }, fetch: warehouse([], log) });
    expect(await c.publishMetricView(target, { name: 'orders_metrics', yaml, comment: "Certified metrics on main.shop.orders, it's exported." })).toEqual({ view: 'main.certified.orders_metrics', action: 'created' });
    expect(log.sql[0]).toMatch(/FROM `main`\.information_schema\.tables WHERE table_schema = 'certified' AND table_name = 'orders_metrics'/);
    expect(log.sql[1]).toBe(`CREATE OR REPLACE VIEW \`main\`.\`certified\`.\`orders_metrics\` COMMENT 'Certified metrics on main.shop.orders, it\\'s exported. ${EXPORT_MARKER}' WITH METRICS LANGUAGE YAML AS $$\n${yaml}\n$$`);
  });

  it('replaces its own view and refuses one somebody else made', async () => {
    const log = { sql: [] as string[], auth: [] as string[], polls: 0 };
    const ours = new DatabricksConnector({ host: 'https://dbc-1.cloud.databricks.com', warehouseId: 'wh1', auth: { type: 'token', token: 'pat' }, fetch: warehouse([['METRIC_VIEW', `old ${EXPORT_MARKER}`]], log) });
    expect((await ours.publishMetricView(target, { name: 'orders_metrics', yaml, comment: '' })).action).toBe('replaced');
    const theirs = new DatabricksConnector({ host: 'https://dbc-1.cloud.databricks.com', warehouseId: 'wh1', auth: { type: 'token', token: 'pat' }, fetch: warehouse([['METRIC_VIEW', 'Finance team metrics']], log) });
    await expect(theirs.publishMetricView(target, { name: 'orders_metrics', yaml, comment: '' })).rejects.toThrow(/not created by this export/);
    await expect(ours.publishMetricView(target, { name: 'orders_metrics', yaml: 'x: $$', comment: '' })).rejects.toThrow(/\$\$/);
    expect(log.sql.filter((s) => s.startsWith('CREATE'))).toHaveLength(1);
  });
});
