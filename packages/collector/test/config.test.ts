import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { CollectorConfig, interpolate } from '../src/config.ts';
import { connectorFor, executeTask, sourceTimeouts } from '../src/runner.ts';

// The shapes the console wizard writes must parse here unchanged.

describe('collector config', () => {
  it('accepts a Databricks source as the wizard writes it, secrets from the environment', () => {
    const yaml = [
      'server:',
      '  url: http://127.0.0.1:8787',
      'policy: { level: L2, profile: catalog, scanAllowed: true, rules: [] }',
      'sources:',
      '  - id: lakehouse',
      '    kind: databricks',
      '    host: https://dbc-1234abcd-5678.cloud.databricks.com',
      '    warehouseId: "1234567890"',
      '    auth: { type: oauth, clientId: ${X_DATABRICKS_CLIENT_ID}, clientSecret: ${X_DATABRICKS_CLIENT_SECRET} }',
      '    include: [main.sales, main]',
      '    metricViews: { dir: /srv/repo/metric_views }',
    ].join('\n');
    const c = CollectorConfig.parse(parse(interpolate(yaml, { X_DATABRICKS_CLIENT_ID: 'sp', X_DATABRICKS_CLIENT_SECRET: 's' })));
    expect(c.sources[0]).toMatchObject({ kind: 'databricks', warehouseId: '1234567890', auth: { type: 'oauth', clientId: 'sp' }, include: [['main', 'sales'], ['main']], sampleRows: 100000 });
  });

  it('publishes metric views only for a source that opts in, into a plain schema name', async () => {
    const source = { id: 'lake', kind: 'databricks', host: 'https://dbc-1.cloud.databricks.com', warehouseId: 'wh', auth: { type: 'token', token: 't' } };
    expect(() => CollectorConfig.parse({ sources: [{ ...source, publish: { metricViews: { catalog: 'main', schema: 'x; DROP' } } }] })).toThrow();
    const config = CollectorConfig.parse({ sources: [source] });
    const task = { id: 't1', kind: 'publish.metric_view' as const, source: 'lake', input: { name: 'orders_metrics', yaml: 'version: 1.1', comment: '' }, leaseExpiresAt: new Date().toISOString() };
    expect(await executeTask(task, config)).toMatchObject({ status: 'error', error: { code: 'not_enabled' } });
  });

  it('reads SQL Server sources: TLS verified by default, SQL or Entra sign-in', () => {
    const ms = { id: 'dw', kind: 'sqlserver', host: 'sql.example.test', database: 'AdventureWorksDW', auth: { type: 'sql', user: 'u', password: 'p' } };
    expect(CollectorConfig.parse({ sources: [ms] }).sources[0]).toMatchObject({ port: 1433, encrypt: true, trustServerCertificate: false });
    expect(CollectorConfig.parse({ sources: [{ ...ms, auth: { type: 'entraServicePrincipal', tenantId: 't', clientId: 'c', clientSecret: 's' } }] }).sources[0]).toMatchObject({ auth: { type: 'entraServicePrincipal' } });
    expect(() => CollectorConfig.parse({ sources: [{ ...ms, host: 'https://sql.example.test' }] })).toThrow();
    expect(() => CollectorConfig.parse({ sources: [{ ...ms, auth: { type: 'entraServicePrincipal', tenantId: 't' } }] })).toThrow();
    expect(() => CollectorConfig.parse({ sources: [{ ...ms, database: '' }] })).toThrow();
  });

  it('keeps MySQL public-key retrieval off unless the source turns it on', () => {
    const mysql = { id: 'm', kind: 'mysql', connection: 'mysql://u:p@db:3306/' };
    expect(CollectorConfig.parse({ sources: [mysql] }).sources[0]).toMatchObject({ allowPublicKeyRetrieval: false });
    expect(CollectorConfig.parse({ sources: [{ ...mysql, allowPublicKeyRetrieval: true }] }).sources[0]).toMatchObject({ allowPublicKeyRetrieval: true });
    expect(() => CollectorConfig.parse({ sources: [{ ...mysql, allowPublicKeyRetrieval: 'yes' }] })).toThrow();
  });

  it('accepts saved queries without a dbt manifest and refuses an empty dbt block', () => {
    const base = { sources: [{ id: 'w', kind: 'postgres', connection: 'postgres://x' }] };
    expect(CollectorConfig.parse({ ...base, sources: [{ ...base.sources[0], dbt: { savedQueriesDir: '/sql' } }] }).sources[0]).toMatchObject({ dbt: { savedQueriesDir: '/sql' } });
    expect(() => CollectorConfig.parse({ ...base, sources: [{ ...base.sources[0], dbt: {} }] })).toThrow(/manifestPath/);
  });

  describe('baseUrl for Snowflake and BigQuery', () => {
    const snowflake = { id: 'sf', kind: 'snowflake', account: 'xy12345.eu-central-1', user: 'collector', warehouse: 'META_WH', auth: { type: 'pat', token: 'pat-1' } };
    const bigquery = { id: 'bq', kind: 'bigquery', projectId: 'shop-analytics', auth: { type: 'token', accessToken: 'ya29.test' } };

    it('is optional, and absent means the vendor origin', () => {
      for (const source of [snowflake, bigquery]) expect(CollectorConfig.parse({ sources: [source] }).sources[0]).not.toHaveProperty('baseUrl');
    });

    it('takes https anywhere and plain http only on loopback', () => {
      for (const source of [snowflake, bigquery]) {
        const parse = (baseUrl: string) => CollectorConfig.parse({ sources: [{ ...source, baseUrl }] }).sources[0];
        expect(parse('https://proxy.internal.example:8443')).toMatchObject({ baseUrl: 'https://proxy.internal.example:8443' });
        expect(parse('http://127.0.0.1:9050')).toMatchObject({ baseUrl: 'http://127.0.0.1:9050' });
        expect(parse('http://localhost:9050/')).toMatchObject({ baseUrl: 'http://localhost:9050/' });
        for (const bad of ['http://proxy.internal.example', 'http://10.0.0.5:9050', 'http://127.0.0.1.evil.example', 'ftp://127.0.0.1', 'not a url']) {
          expect(() => parse(bad), bad).toThrow(/https/);
        }
      }
    });

    it('sends every request, credentials included, to the configured origin', async () => {
      const seen: Array<{ host: string; path: string; auth: string }> = [];
      const server = createServer((req: IncomingMessage, res) => {
        seen.push({ host: String(req.headers.host), path: String(req.url), auth: String(req.headers.authorization ?? '') });
        // Refused, so the connector stops after the first call of each kind.
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"message":"refused"}');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const config = CollectorConfig.parse({ sources: [{ ...snowflake, baseUrl: origin }, { ...bigquery, baseUrl: origin }] });
        for (const source of config.sources) {
          const connector = connectorFor(source);
          try {
            expect(await connector.test()).toMatchObject({ connected: false });
          } finally {
            await connector.close();
          }
        }
      } finally {
        server.close();
      }
      const host = origin.slice('http://'.length);
      expect(seen.find((r) => r.path.startsWith('/api/v2/statements'))).toMatchObject({ host, auth: 'Bearer pat-1' });
      expect(seen.find((r) => r.path.startsWith('/bigquery/v2/projects/shop-analytics/'))).toMatchObject({ host, auth: 'Bearer ya29.test' });
    });
  });

  describe('source timeouts', () => {
    const pg = { id: 'w', kind: 'postgres', connection: 'postgres://x' };

    it('default to 15 s to connect and 120 s per statement', () => {
      expect(CollectorConfig.parse({ sources: [pg] }).sources[0]).toMatchObject({ timeouts: { connectSeconds: 15, querySeconds: 120 } });
      expect(sourceTimeouts(CollectorConfig.parse({ sources: [pg] }).sources[0]!)).toEqual({ connectTimeoutMs: 15_000, statementTimeoutMs: 120_000 });
    });

    it('are set per source, partly or wholly, within bounds', () => {
      const yaml = ['sources:', '  - id: w', '    kind: mysql', '    connection: mysql://x/', '    timeouts: { connectSeconds: 5 }', '  - id: c', '    kind: mongodb', '    connection: mongodb://x/', '    timeouts: { connectSeconds: 3, querySeconds: 600 }'].join('\n');
      const [a, b] = CollectorConfig.parse(parse(yaml)).sources;
      expect(a).toMatchObject({ timeouts: { connectSeconds: 5, querySeconds: 120 } });
      expect(sourceTimeouts(b!)).toEqual({ connectTimeoutMs: 3_000, statementTimeoutMs: 600_000 });
      for (const bad of [{ connectSeconds: 0 }, { connectSeconds: 301 }, { querySeconds: 3601 }, { querySeconds: 1.5 }]) {
        expect(() => CollectorConfig.parse({ sources: [{ ...pg, timeouts: bad }] }), JSON.stringify(bad)).toThrow();
      }
    });
  });
});
