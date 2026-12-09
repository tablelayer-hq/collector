import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Policy, generateKeyPair, verifyManifest } from '@ctx/protocol';
import { PostgresConnector } from '@ctx/connectors';
import { CollectorConfig, buildSourceSnapshot, decodePart } from '../src/index.ts';
import { main } from '../src/cli.ts';

const fixtures = new URL('../../../fixtures/demo-warehouse/', import.meta.url).pathname;
let pg: StartedPostgreSqlContainer;
let url: string;

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:16-alpine').withDatabase('shop').start();
  url = pg.getConnectionUri();
  const c = new PostgresConnector({ connectionString: url });
  await (c as unknown as { pool: { query(s: string): Promise<unknown> } }).pool.query(await readFile(join(fixtures, 'day1.sql'), 'utf8'));
  await c.close();
}, 120_000);
afterAll(async () => pg?.stop());

const config = () =>
  CollectorConfig.parse({
    policy: { level: 'L2', scanAllowed: true },
    sources: [{ id: 'warehouse', kind: 'postgres', connection: url, include: ['shop.core', 'shop.staging'], dbt: { manifestPath: join(fixtures, 'dbt/target/manifest.json'), savedQueriesDir: join(fixtures, 'saved_queries') } }],
  });

const withModels = () =>
  CollectorConfig.parse({
    policy: { level: 'L2', scanAllowed: true },
    sources: [{ id: 'warehouse', kind: 'postgres', connection: url, include: ['shop.core'], lookml: { projectDir: join(fixtures, 'lookml') }, cube: { modelDir: join(fixtures, 'cube') }, powerbi: { modelPath: join(fixtures, 'powerbi') } }],
  });

describe('demo warehouse (collector gate)', () => {
  it('builds a signed snapshot without values for email and notes', async () => {
    const keys = generateKeyPair();
    const cfg = config();
    const snap = await buildSourceSnapshot(cfg.sources[0]!, { config: cfg, serverPolicy: Policy.parse({ level: 'L2', scanAllowed: true }), policyVersion: 1, collectorId: 'col_test', privateKeyPem: keys.privateKeyPem });
    expect(verifyManifest(snap.manifest, keys.publicKey)).toEqual({ ok: true });
    const parts = snap.parts.map((p) => decodePart(p.body));
    const all = JSON.stringify(parts);
    expect(all).not.toMatch(/example\.test/);
    expect(all).not.toMatch(/Leave at door/);
    expect(all).not.toMatch(/prefers invoice/);
    const datasets = parts.flatMap((p) => p.datasets);
    expect(datasets.map((d) => `${d.namespace[1]}.${d.name}`).sort()).toEqual([
      'core.customers', 'core.order_items', 'core.orders', 'core.payments', 'core.products', 'core.refunds', 'staging.stg_orders', 'staging.stg_reviews',
    ]);
    const orders = datasets.find((d) => d.name === 'orders')!;
    expect(orders.rowCount).toBe(20000);
    const status = orders.fields.find((f) => f.name === 'status')!;
    expect(status.topValues?.map((t) => t.v).sort()).toEqual(['cancelled', 'completed', 'pending', 'refunded', 'shipped']);
    for (const name of ['email', 'notes']) {
      for (const d of datasets) {
        const f = d.fields.find((x) => x.name === name);
        if (!f) continue;
        expect(f.class).not.toBe('none');
        expect(f.topValues).toBeNull();
        expect(f.samples).toBeNull();
        expect(f.range).toBeNull();
      }
    }
    expect(parts[0]!.artifacts.map((a) => a.name).sort()).toEqual(['Revenue', 'Revenue']);
    expect(parts[0]!.lineage).toHaveLength(1);
    expect(orders.keys.foreign).toEqual([]);
  }, 60_000);

  it('carries semantic-model measures and joins, resolved to the extracted tables', async () => {
    const cfg = withModels();
    const snap = await buildSourceSnapshot(cfg.sources[0]!, { config: cfg, serverPolicy: Policy.parse({ level: 'L2', scanAllowed: true }), policyVersion: 1, collectorId: 'col_test', privateKeyPem: generateKeyPair().privateKeyPem });
    const artifacts = decodePart(snap.parts[0]!.body).artifacts;
    expect(new Set(artifacts.map((a) => a.tool))).toEqual(new Set(['lookml', 'cube', 'powerbi']));
    expect(artifacts.find((a) => a.name === 'Booked revenue')?.refs).toEqual([{ namespace: ['shop', 'core'], name: 'orders' }]);
    expect(artifacts.flatMap((a) => a.joins)).toContainEqual({ left: { namespace: ['shop', 'core'], name: 'orders' }, right: { namespace: ['shop', 'core'], name: 'customers' }, on: [['customer_id', 'customer_id']] });
  }, 60_000);

  it('dry run writes the exact payload and logs egress', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'collector-'));
    const cfgPath = join(dir, 'collector.yaml');
    await writeFile(cfgPath, `policy: { level: L2, scanAllowed: true }\nsources:\n  - id: warehouse\n    kind: postgres\n    connection: \${DEMO_PG}\n    include: [shop.core]\n`);
    process.env['DEMO_PG'] = url;
    const code = await main(['node', 'collector', 'snapshot', '--dry-run', '-c', cfgPath, '--state-dir', join(dir, 'state'), '--out', join(dir, 'out')]);
    expect(code).toBe(0);
    const log = (await readFile(join(dir, 'state', 'egress.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    // The source connection is real and logged by origin; nothing leaves for the server.
    expect(log[0]).toMatchObject({ kind: 'source', source: 'warehouse', sourceKind: 'postgres', host: new URL(url).hostname, port: Number(new URL(url).port) });
    expect(log.length).toBeGreaterThan(2);
    expect(log.slice(1).every((e) => e.dryRun === true)).toBe(true);
    const part = await readFile(join(dir, 'out', 'warehouse', 'part-0.readable.json'), 'utf8');
    expect(part).not.toMatch(/example\.test/);
  }, 60_000);

  it('measures join evidence and validates SQL without executing it', async () => {
    const c = new PostgresConnector({ connectionString: url });
    try {
      const fk = await c.joinEvidence({ left: { dataset: { namespace: ['shop', 'core'], name: 'orders' }, fields: ['customer_id'] }, right: { dataset: { namespace: ['shop', 'core'], name: 'customers' }, fields: ['customer_id'] }, sampleSize: 100000, seed: 1 });
      expect(fk.containment).toBeGreaterThan(0.95);
      expect(fk.containment).toBeLessThan(1);
      const ff = await c.joinEvidence({ left: { dataset: { namespace: ['shop', 'staging'], name: 'stg_reviews' }, fields: ['product_id'] }, right: { dataset: { namespace: ['shop', 'core'], name: 'products' }, fields: ['product_id'] }, sampleSize: 100000, seed: 1 });
      expect(ff.containment).toBeLessThan(0.1);
      expect((await c.validateSql('SELECT status, sum(net_amount) FROM core.orders GROUP BY 1', 5000)).status).toBe('pass');
      const bad = await c.validateSql("SELECT nope FROM core.orders WHERE status = 'secret-literal'", 5000);
      expect(bad).toMatchObject({ status: 'fail', errorClass: 'unknown_object' });
      expect(bad.message).not.toContain('secret-literal');
      expect((await c.validateSql('DELETE FROM core.orders; SELECT 1', 5000)).status).toBe('fail');
      // A read-only second statement is refused too: only one statement reaches the server.
      expect(await c.validateSql('SELECT 1; SELECT count(*) FROM core.orders', 5000)).toMatchObject({ status: 'fail', errorClass: 'syntax' });
      const [{ n }] = (await (c as unknown as { pool: { query(s: string): Promise<{ rows: Array<{ n: string }> }> } }).pool.query('SELECT count(*) AS n FROM core.orders')).rows as [{ n: string }];
      expect(Number(n)).toBe(20000);
    } finally {
      await c.close();
    }
  }, 60_000);

  it('ships the roles that may read each table, names only, through role membership', async () => {
    const c = new PostgresConnector({ connectionString: url });
    const sql = (c as unknown as { pool: { query(s: string): Promise<unknown> } }).pool;
    await sql.query(`CREATE ROLE finance_ro NOLOGIN; GRANT USAGE ON SCHEMA core TO finance_ro; GRANT SELECT ON core.payments, core.refunds TO finance_ro;
                     CREATE ROLE analysts NOLOGIN; GRANT SELECT ON core.orders TO analysts; CREATE ROLE ana_reader LOGIN IN ROLE analysts;`);
    await c.close();
    const cfg = config();
    const keys = generateKeyPair();
    const snap = await buildSourceSnapshot(cfg.sources[0]!, { config: cfg, serverPolicy: Policy.parse({ level: 'L2', scanAllowed: true }), policyVersion: 1, collectorId: 'col_test', privateKeyPem: keys.privateKeyPem });
    const parts = snap.parts.map((p) => decodePart(p.body));
    const grants = parts.flatMap((p) => p.grants ?? []).map((g) => `${g.role}:${g.dataset.namespace[1]}.${g.dataset.name}`).sort();
    expect(grants).toEqual(expect.arrayContaining(['analysts:core.orders', 'ana_reader:core.orders', 'finance_ro:core.payments', 'finance_ro:core.refunds']));
    expect(grants.some((g) => g.startsWith('postgres:') || g.startsWith('test:'))).toBe(false);
    expect(parts.slice(1).every((p) => p.grants === undefined)).toBe(true);
  }, 60_000);
});
