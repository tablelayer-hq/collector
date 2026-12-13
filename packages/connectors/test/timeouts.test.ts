import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BigQueryConnector, ClickHouseConnector, DatabricksConnector, MongoDbConnector, MySqlConnector, PostgresConnector, SqlServerConnector, RedshiftConnector, SnowflakeConnector, CLIENT_TIMEOUT_GRACE_MS, type Connector } from '../src/index.ts';

// A source that accepts connections and never answers (a stalled server, a dropped
// route) fails every kind's connection test with error class `timeout` within its limits,
// instead of holding the collector.

let server: Server;
let port = 0;
const sockets = new Set<Socket>();

beforeAll(async () => {
  server = createServer((s) => {
    sockets.add(s);
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

const limits = { connectTimeoutMs: 400, statementTimeoutMs: 400 };

async function timesOut(make: () => Connector, budgetMs: number) {
  const c = make();
  const started = Date.now();
  try {
    const report = await c.test();
    return { report, ms: Date.now() - started, budgetMs };
  } finally {
    await Promise.race([c.close().catch(() => undefined), new Promise((r) => setTimeout(r, 2000))]);
  }
}

describe('a source that stops answering', () => {
  it('times out on every kind, within its connect or request limit', async () => {
    const local = `127.0.0.1:${port}`;
    // Wire drivers fail on the connect timeout; HTTP kinds on the request limit plus the client grace.
    const http = limits.statementTimeoutMs + CLIENT_TIMEOUT_GRACE_MS + 3000;
    const results = await Promise.all([
      timesOut(() => new PostgresConnector({ connectionString: `postgres://u:p@${local}/db`, ...limits }), 3000).then((r) => ({ kind: 'postgres', ...r })),
      timesOut(() => new RedshiftConnector({ connectionString: `postgres://u:p@${local}/db?sslmode=disable`, ...limits }), 3000).then((r) => ({ kind: 'redshift', ...r })),
      timesOut(() => new MySqlConnector({ connectionString: `mysql://u:p@${local}/`, ...limits }), 3000).then((r) => ({ kind: 'mysql', ...r })),
      timesOut(() => new SqlServerConnector({ host: '127.0.0.1', port, database: 'db', auth: { type: 'sql', user: 'u', password: 'p' }, ...limits }), 3000).then((r) => ({ kind: 'sqlserver', ...r })),
      timesOut(() => new MongoDbConnector({ connectionString: `mongodb://${local}/?directConnection=true`, ...limits }), 3000).then((r) => ({ kind: 'mongodb', ...r })),
      timesOut(() => new ClickHouseConnector({ url: `http://${local}`, user: 'u', password: 'p', statementTimeoutMs: limits.statementTimeoutMs }), http).then((r) => ({ kind: 'clickhouse', ...r })),
      timesOut(() => new SnowflakeConnector({ account: 'acc', user: 'u', warehouse: 'w', auth: { type: 'pat', token: 't' }, baseUrl: `http://${local}`, statementTimeoutMs: limits.statementTimeoutMs }), http).then((r) => ({ kind: 'snowflake', ...r })),
      timesOut(() => new BigQueryConnector({ projectId: 'p', auth: { type: 'token', accessToken: 't' }, baseUrl: `http://${local}`, statementTimeoutMs: limits.statementTimeoutMs }), http).then((r) => ({ kind: 'bigquery', ...r })),
      timesOut(() => new DatabricksConnector({ host: `http://${local}`, warehouseId: 'wh', auth: { type: 'token', token: 't' }, statementTimeoutMs: limits.statementTimeoutMs }), http).then((r) => ({ kind: 'databricks', ...r })),
    ]);
    for (const r of results) {
      expect(r.report, r.kind).toMatchObject({ connected: false, errorClass: 'timeout' });
      expect(r.ms, r.kind).toBeLessThan(r.budgetMs);
    }
  }, 30_000);
});
