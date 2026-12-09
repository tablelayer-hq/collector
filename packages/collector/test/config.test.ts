import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { CollectorConfig, interpolate } from '../src/config.ts';
import { executeTask } from '../src/runner.ts';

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

  it('accepts saved queries without a dbt manifest and refuses an empty dbt block', () => {
    const base = { sources: [{ id: 'w', kind: 'postgres', connection: 'postgres://x' }] };
    expect(CollectorConfig.parse({ ...base, sources: [{ ...base.sources[0], dbt: { savedQueriesDir: '/sql' } }] }).sources[0]).toMatchObject({ dbt: { savedQueriesDir: '/sql' } });
    expect(() => CollectorConfig.parse({ ...base, sources: [{ ...base.sources[0], dbt: {} }] })).toThrow(/manifestPath/);
  });
});
