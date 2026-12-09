// A fake Databricks SQL Statement Execution API and the shop it answers for:
// statements answered by pattern, one that stays RUNNING for a poll, a chunked result,
// OAuth M2M and failures with Databricks error classes. Shared by the connector tests
// and the replay recorder (record-replay.ts).

export type Answer = { cols: string[]; rows: Array<Array<string | null>> } | { error: string; code?: string };

export function fakeWarehouse(answer: (sql: string) => Answer, log: { sql: string[]; auth: string[]; polls: number }): typeof fetch {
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
      if (body.warehouse_id !== 'wh1') throw new Error(`unexpected warehouse ${body.warehouse_id}`);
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

export const metricViewYaml = `version: 0.1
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

export function shop(sql: string): Answer {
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
