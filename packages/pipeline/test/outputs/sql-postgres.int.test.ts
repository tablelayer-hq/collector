import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresOutputWriter, postgresOutputGrants, type OutputWriter } from '../../src/index.ts';
import { CANARY, ctx, sampleLedger, sampleResult } from './helpers.ts';

// The SQL destination on Postgres 16 with the write role from the grants script:
// table, view and runs in the output schema; an atomic swap that readers never see
// half done; a failed run that leaves the last table in place; and a role that cannot
// write anywhere else.

let container: StartedPostgreSqlContainer;
let admin: pg.Client;
let writer: OutputWriter;
let writerUri: string;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').withDatabase('app').start();
  admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  await admin.query('CREATE TABLE public.orders (id int)');
  await admin.query('CREATE ROLE bi_reader LOGIN PASSWORD \'reader\'');
  const script = postgresOutputGrants('metrics_out', 'metrics_writer').replace(':password', "'writer-pw'").replace(':database', 'app');
  for (const stmt of script.split('\n').filter((l) => !l.startsWith('--'))) await admin.query(stmt);
  await admin.query('GRANT USAGE ON SCHEMA metrics_out TO bi_reader');
  await admin.query('ALTER DEFAULT PRIVILEGES FOR ROLE metrics_writer IN SCHEMA metrics_out GRANT SELECT ON TABLES TO bi_reader');
  const u = new URL(container.getConnectionUri());
  u.username = 'metrics_writer';
  u.password = 'writer-pw';
  writerUri = u.toString();
  writer = new PostgresOutputWriter({ connectionString: writerUri, schema: 'metrics_out' });
}, 120_000);

afterAll(async () => {
  await admin?.end();
  await container?.stop();
});

const q = async (sql: string) => (await admin.query(sql)).rows;

describe('Postgres SQL destination', { timeout: 120_000 }, () => {
  it('writes the table, the view and a runs row', async () => {
    const result = sampleResult();
    const receipt = await writer.write(result, sampleLedger(result), ctx());
    expect(receipt).toMatchObject({ kind: 'sql', location: 'metrics_out.pl_support_load', rows: 4 });
    const rows = await q("SELECT tier, tickets, revenue::text AS revenue, active, day::text AS day, updated_at FROM metrics_out.v_support_load ORDER BY tickets DESC");
    expect(rows[0]).toEqual({ tier: 'free', tickets: '120', revenue: '1200.50', active: true, day: '2026-12-01', updated_at: new Date('2026-12-01T10:00:00Z') });
    const types = await q("SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'metrics_out' AND table_name = 'pl_support_load' ORDER BY ordinal_position");
    expect(types.map((t) => t.data_type)).toEqual(['text', 'bigint', 'double precision', 'numeric', 'boolean', 'date', 'timestamp with time zone']);
    const runs = await q(`SELECT status, row_count, column_count, table_name FROM metrics_out.runs WHERE run_id = '${result.run}'`);
    expect(runs).toEqual([{ status: 'ok', row_count: '4', column_count: 7, table_name: 'pl_support_load' }]);
    // The reader sees the new objects through the default privileges.
    const reader = new pg.Client({ connectionString: writerUri.replace('metrics_writer:writer-pw', 'bi_reader:reader') });
    await reader.connect();
    expect((await reader.query('SELECT count(*)::int AS n FROM metrics_out.v_support_load')).rows[0].n).toBe(4);
    await reader.end();
  });

  it('swaps atomically: a reader polling the view sees the old rows or the new ones, never a part', async () => {
    const first = sampleResult();
    await writer.write(first, sampleLedger(first), ctx());
    const big = { ...sampleResult(), rows: Array.from({ length: 40_000 }, (_, i) => [`t${i}`, i, i / 2, '1.00', true, '2026-12-01', '2026-12-01T00:00:00.000Z'] as Array<string | number | boolean | null>) };
    const seen = new Set<number>();
    let done = false;
    const reader = new pg.Client({ connectionString: container.getConnectionUri() });
    await reader.connect();
    const poll = (async () => {
      while (!done) seen.add((await reader.query('SELECT count(*)::int AS n FROM metrics_out.v_support_load')).rows[0].n as number);
    })();
    await writer.write(big, sampleLedger(big), ctx());
    done = true;
    await poll;
    seen.add((await reader.query('SELECT count(*)::int AS n FROM metrics_out.v_support_load')).rows[0].n as number);
    await reader.end();
    expect([...seen].every((n) => n === 4 || n === 40_000)).toBe(true);
    expect(seen.has(40_000)).toBe(true);
    expect((await q("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'metrics_out' AND tablename LIKE '%\\_\\_%'"))[0].n).toBe(0);
  });

  it('keeps a customer view on ours while the columns stay, and follows a change of columns', async () => {
    await admin.query('CREATE VIEW public.free_tier AS SELECT * FROM metrics_out.v_support_load WHERE tier = \'free\'');
    const again = sampleResult();
    await writer.write(again, sampleLedger(again), ctx());
    expect(await q('SELECT tickets FROM public.free_tier')).toEqual([{ tickets: '120' }]);
    await admin.query('DROP VIEW public.free_tier');
    const changed = { ...sampleResult(), columns: [{ name: 'tier', type: 'VARCHAR' }, { name: 'share', type: 'DOUBLE' }], rows: [['free', 0.75]] };
    await writer.write(changed, sampleLedger(changed), ctx());
    expect(await q('SELECT * FROM metrics_out.v_support_load')).toEqual([{ tier: 'free', share: 0.75 }]);
  });

  it('leaves the last table in place when a run fails, and keeps values out of the error', async () => {
    const before = await q('SELECT * FROM metrics_out.v_support_load');
    const bad = { ...sampleResult(), columns: [{ name: 'tier', type: 'VARCHAR' }, { name: 'n', type: 'BIGINT' }], rows: [['a', 1], ['b', CANARY]] };
    const err = await writer.write(bad, sampleLedger(bad), ctx()).catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'write_failed' });
    expect((err as Error).message).not.toContain(CANARY);
    expect((err as Error).message).toMatch(/SQLSTATE 22P02/);
    expect(await q('SELECT * FROM metrics_out.v_support_load')).toEqual(before);
  });

  it('gives the write role no way into other schemas', async () => {
    const c = new pg.Client({ connectionString: writerUri });
    await c.connect();
    await expect(c.query('CREATE TABLE public.leak (x text)')).rejects.toThrow(/permission denied/);
    await expect(c.query('INSERT INTO public.orders VALUES (1)')).rejects.toThrow(/permission denied/);
    await expect(c.query('SELECT * FROM public.orders')).rejects.toThrow(/permission denied/);
    await expect(c.query('CREATE SCHEMA other')).rejects.toThrow(/permission denied/);
    await c.end();
  });
});
