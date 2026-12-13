import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CollectorConfig } from '../src/config.ts';
import { connectionOrigins, sourceOrigins } from '../src/origins.ts';
import { openConnector } from '../src/runner.ts';
import { EgressLog } from '../src/transport.ts';

// The egress log lists every source origin the collector connects to: host and port,
// never a path, query, user name or password.

const parse = (source: Record<string, unknown>) => CollectorConfig.parse({ sources: [source] }).sources[0]!;

describe('source origins', () => {
  it('reads host and port of the HTTP warehouses, including an overridden baseUrl', () => {
    expect(sourceOrigins(parse({ id: 'sf', kind: 'snowflake', account: 'xy12345_eu', user: 'u', warehouse: 'w', auth: { type: 'pat', token: 't' } }))).toEqual([{ host: 'xy12345-eu.snowflakecomputing.com', port: 443 }]);
    expect(sourceOrigins(parse({ id: 'sf', kind: 'snowflake', account: 'a', user: 'u', warehouse: 'w', auth: { type: 'pat', token: 't' }, baseUrl: 'http://127.0.0.1:9050' }))).toEqual([{ host: '127.0.0.1', port: 9050 }]);
    expect(sourceOrigins(parse({ id: 'bq', kind: 'bigquery', projectId: 'p', auth: { type: 'token', accessToken: 't' } }))).toEqual([{ host: 'bigquery.googleapis.com', port: 443 }]);
    const key = JSON.stringify({ client_email: 'c@p.iam.gserviceaccount.com', private_key: 'k', token_uri: 'https://oauth2.example.test:8443/token' });
    expect(sourceOrigins(parse({ id: 'bq', kind: 'bigquery', projectId: 'p', auth: { type: 'serviceAccount', credentials: key }, baseUrl: 'https://bq-proxy.example.test' }))).toEqual([
      { host: 'bq-proxy.example.test', port: 443 },
      { host: 'oauth2.example.test', port: 8443 },
    ]);
    expect(sourceOrigins(parse({ id: 'db', kind: 'databricks', host: 'https://dbc-1.cloud.databricks.com', warehouseId: 'w', auth: { type: 'token', token: 't' } }))).toEqual([{ host: 'dbc-1.cloud.databricks.com', port: 443 }]);
    expect(sourceOrigins(parse({ id: 'ch', kind: 'clickhouse', url: 'https://ch.example.test:8443', user: 'u', password: 'p' }))).toEqual([{ host: 'ch.example.test', port: 8443 }]);
    expect(sourceOrigins(parse({ id: 'sf', kind: 'snowflake', recording: '/fixtures/sf.json' }))).toEqual([]);
  });

  it('reads only the authority of driver connection strings, with the driver default ports', () => {
    expect(sourceOrigins(parse({ id: 'pg', kind: 'postgres', connection: 'postgres://shop:s3cret@warehouse:5433/shop?sslmode=require' }))).toEqual([{ host: 'warehouse', port: 5433 }]);
    expect(sourceOrigins(parse({ id: 'rs', kind: 'redshift', connection: 'postgres://u:p@cluster.example.test/dev' }))).toEqual([{ host: 'cluster.example.test', port: 5439 }]);
    expect(sourceOrigins(parse({ id: 'ms', kind: 'sqlserver', host: 'sql.example.test', database: 'dw', auth: { type: 'sql', user: 'u', password: 'p' } }))).toEqual([{ host: 'sql.example.test', port: 1433 }]);
    expect(sourceOrigins(parse({ id: 'ms', kind: 'sqlserver', host: 'sql.example.test', port: 14330, database: 'dw', auth: { type: 'sql', user: 'u', password: 'p' } }))).toEqual([{ host: 'sql.example.test', port: 14330 }]);
    expect(sourceOrigins(parse({ id: 'my', kind: 'mysql', connection: 'mysql://root:pw@db.example.test/shop' }))).toEqual([{ host: 'db.example.test', port: 3306 }]);
    expect(sourceOrigins(parse({ id: 'mg', kind: 'mongodb', connection: 'mongodb://u:p%40ss@a.example.test,b.example.test:27018/app?replicaSet=rs0' }))).toEqual([
      { host: 'a.example.test', port: 27017 },
      { host: 'b.example.test', port: 27018 },
    ]);
    expect(sourceOrigins(parse({ id: 'mg', kind: 'mongodb', connection: 'mongodb+srv://u:p@cluster0.example.test/app' }))).toEqual([{ host: 'cluster0.example.test', port: null }]);
    expect(connectionOrigins("host=db.example.test port=6432 user=ro password='s3cret' dbname=shop", 5432)).toEqual([{ host: 'db.example.test', port: 6432 }]);
    expect(connectionOrigins('postgres://u:p@[::1]:5432/db', 5432)).toEqual([{ host: '::1', port: 5432 }]);
    expect(sourceOrigins(parse({ id: 'api', kind: 'api', connector: 'stripe', auth: { type: 'bearer', token: 't' } }))).toEqual([]);
  });

  it('logs one source entry per origin before the connector opens, without credentials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egress-'));
    try {
      const source = parse({ id: 'mg', kind: 'mongodb', connection: 'mongodb://reader:hunter2@a.example.test,b.example.test:27018/app?authSource=admin' });
      const connector = await openConnector(source, undefined, new EgressLog(dir));
      await connector.close();
      const text = await readFile(join(dir, 'egress.log'), 'utf8');
      expect(text).not.toMatch(/hunter2|reader|authSource|\/app/);
      expect(text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
        { ts: expect.any(String), kind: 'source', source: 'mg', sourceKind: 'mongodb', host: 'a.example.test', port: 27017 },
        { ts: expect.any(String), kind: 'source', source: 'mg', sourceKind: 'mongodb', host: 'b.example.test', port: 27018 },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
