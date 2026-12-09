// A fake Snowflake SQL API v2 and the shop it answers for: statements answered by
// pattern, one that stays running (202) for a poll, results split into partitions,
// failures with Snowflake error codes. Shared by the connector tests and the replay
// recorder (record-replay.ts), so the replay fixtures and the tests have one source.

export type Answer = { cols: string[]; rows: Array<Array<string | null>> } | { error: string; code: string; sqlState?: string };

export interface Log {
  sql: string[];
  bodies: Array<Record<string, unknown>>;
  headers: Headers[];
  polls: number;
  partitions: number[];
}

export const newLog = (): Log => ({ sql: [], bodies: [], headers: [], polls: 0, partitions: [] });

export function fakeSnowflake(answer: (sql: string) => Answer, log: Log, opts: { status?: number } = {}): typeof fetch {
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
      if (!/^[0-9a-f-]{36}$/.test(url.searchParams.get('requestId') ?? '')) throw new Error('requestId must be a UUID');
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

export function shop(sql: string): Answer {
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
