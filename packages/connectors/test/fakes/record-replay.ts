import { mkdir, writeFile } from 'node:fs/promises';
import { BigQueryConnector, DatabricksConnector, SnowflakeConnector, type Connector, type ExtractOptions } from '../../src/index.ts';
import * as bigquery from './bigquery.ts';
import * as databricks from './databricks.ts';
import * as snowflake from './snowflake.ts';

// Records the fake warehouse APIs into replay fixtures (fixtures/replay/<kind>.json):
// each connector runs its connection test, both extraction profiles and a few SQL
// validations through the same fakes the unit tests use, and every request/response
// pair is kept. A replay server (the platform's connector matrix) answers a collector
// configured with REPLAY_SOURCES below from these files, so the fixtures have one
// source: the fakes. Regenerate after changing a fake or a connector's queries:
//
//   node packages/connectors/test/fakes/record-replay.ts

/** How a collector must be configured for the replay to match (sampleRows is the config default). */
export const REPLAY_SOURCES = {
  snowflake: { account: 'acme-replay', user: 'collector', warehouse: 'META_WH', auth: { type: 'pat', token: 'replay-pat' }, include: [['ANALYTICS', 'SHOP']] },
  databricks: { warehouseId: 'wh1', auth: { type: 'token', token: 'replay-token' }, include: [['main', 'shop']] },
  bigquery: { projectId: 'acme-prod', auth: { type: 'token', accessToken: 'replay-token' }, include: [['acme-prod', 'shop']] },
} as const;
const SAMPLE_ROWS = 100_000;
// A statement no fake knows, recorded once so the replay answers unknown SQL in the vendor's own error format.
const UNKNOWN_SQL = 'SELECT unknown_column FROM replay_unknown_object';

export interface Exchange {
  method: string;
  /** Path with the query string, minus per-request values (requestId, retry). */
  path: string;
  /** The SQL text in the request body (`statement` or `query`), when there is one. */
  sql?: string;
  status: number;
  body: unknown;
}

const VOLATILE_PARAMS = ['requestId', 'retry'];

export function requestKey(method: string, url: URL, body: string | null): Pick<Exchange, 'method' | 'path' | 'sql'> {
  const params = [...url.searchParams].filter(([k]) => !VOLATILE_PARAMS.includes(k)).sort(([a], [b]) => a.localeCompare(b));
  const path = url.pathname + (params.length ? `?${new URLSearchParams(params)}` : '');
  let sql: string | undefined;
  try {
    const parsed = body ? (JSON.parse(body) as { statement?: unknown; query?: unknown }) : null;
    const text = parsed?.statement ?? parsed?.query;
    if (typeof text === 'string') sql = text;
  } catch {
    // form bodies (token exchanges) carry no SQL
  }
  return { method, path, ...(sql === undefined ? {} : { sql }) };
}

function recorder(inner: typeof fetch, out: Exchange[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? init.body : init?.body ? Buffer.from(init.body as ArrayBuffer).toString() : null;
    const res = await inner(input, init);
    const text = await res.clone().text();
    const key = requestKey(init?.method ?? 'GET', url, body);
    if (!out.some((e) => e.method === key.method && e.path === key.path && e.sql === key.sql)) out.push({ ...key, status: res.status, body: text ? JSON.parse(text) : null });
    return res;
  }) as typeof fetch;
}

/** One kind's recording, as written to fixtures/replay/<kind>.json. */
async function record(kind: keyof typeof REPLAY_SOURCES, make: (f: typeof fetch) => Connector, inner: () => typeof fetch, include: string[][], validate: string[]): Promise<string> {
  const exchanges: Exchange[] = [];
  const c = make(recorder(inner(), exchanges));
  try {
    await c.test();
    for (const profile of ['catalog', 'scan'] as const) await c.extract({ profile, scanAllowed: true, include } satisfies ExtractOptions);
    for (const sql of [...validate, UNKNOWN_SQL]) await c.validateSql?.(sql, 10_000);
  } finally {
    await c.close();
  }
  if (!exchanges.some((e) => e.sql?.includes('replay_unknown_object'))) throw new Error(`${kind}: the unknown statement was not recorded`);
  return `${JSON.stringify({ kind, source: REPLAY_SOURCES[kind], exchanges }, null, 2)}\n`;
}

const LOCAL = 'http://127.0.0.1:9';
const s = REPLAY_SOURCES;

/** Every kind's fixture text, keyed by kind. */
export async function recordAll(): Promise<Record<keyof typeof REPLAY_SOURCES, string>> {
  return {
    snowflake: await record(
      'snowflake',
      (f) => new SnowflakeConnector({ account: s.snowflake.account, user: s.snowflake.user, warehouse: s.snowflake.warehouse, auth: s.snowflake.auth, sampleRows: SAMPLE_ROWS, baseUrl: LOCAL, fetch: f }),
      () => snowflake.fakeSnowflake(snowflake.shop, snowflake.newLog()),
      s.snowflake.include.map((p) => [...p]),
      ['SELECT SUM(o.AMOUNT) FROM ANALYTICS.SHOP.ORDERS o'],
    ),
    databricks: await record(
      'databricks',
      (f) => new DatabricksConnector({ host: LOCAL, warehouseId: s.databricks.warehouseId, auth: s.databricks.auth, sampleRows: SAMPLE_ROWS, fetch: f }),
      () => databricks.fakeWarehouse(databricks.shop, { sql: [], auth: [], polls: 0 }),
      s.databricks.include.map((p) => [...p]),
      ['SELECT sum(amount) FROM main.shop.orders'],
    ),
    bigquery: await record(
      'bigquery',
      (f) => new BigQueryConnector({ projectId: s.bigquery.projectId, auth: s.bigquery.auth, sampleRows: SAMPLE_ROWS, baseUrl: LOCAL, fetch: f }),
      () => bigquery.fakeBigQuery(bigquery.shop, bigquery.newLog()),
      s.bigquery.include.map((p) => [...p]),
      ['SELECT SUM(amount) FROM `acme-prod.shop.orders`'],
    ),
  };
}

export const replayDir = new URL('../../fixtures/replay/', import.meta.url);

if (import.meta.url === `file://${process.argv[1]}`) {
  await mkdir(replayDir, { recursive: true });
  for (const [kind, text] of Object.entries(await recordAll())) {
    await writeFile(new URL(`${kind}.json`, replayDir), text);
    console.log(`${kind}: ${(JSON.parse(text) as { exchanges: unknown[] }).exchanges.length} exchanges`);
  }
}
