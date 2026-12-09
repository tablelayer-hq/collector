// A fake BigQuery REST API v2 and the shop it answers for: a JWT-bearer token exchange,
// paged datasets.list, jobs.query answered by pattern with one job that is not complete
// on the first response, paged getQueryResults, dry runs and errors in Google's error
// format. Shared by the connector tests and the replay recorder (record-replay.ts).

export type Answer = { cols: Array<string | [string, string]>; rows: Array<Array<string | null>> } | { error: string; reason: string; status?: number };

export interface Log {
  queries: Array<Record<string, unknown> & { query: string }>;
  auth: string[];
  tokenForms: URLSearchParams[];
  polls: Array<URLSearchParams>;
  pages: number;
}

export const newLog = (): Log => ({ queries: [], auth: [], tokenForms: [], polls: [], pages: 0 });
export const BASE = 'http://127.0.0.1:9';

export function fakeBigQuery(answer: (sql: string) => Answer, log: Log, opts: { incomplete?: RegExp } = {}): typeof fetch {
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

export const modified = Date.parse('2026-12-01T10:00:00.000Z');

export function shop(sql: string): Answer {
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
