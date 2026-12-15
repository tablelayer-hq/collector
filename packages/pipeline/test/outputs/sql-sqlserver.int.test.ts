import sql from 'mssql';
import { Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqlServerOutputWriter, sqlServerOutputGrants, type OutputWriter } from '../../src/index.ts';
import { LoopbackContainer } from '../../../connectors/test/containers.ts';
import { CANARY, ctx, sampleLedger, sampleResult } from './helpers.ts';

// The SQL destination on SQL Server 2022 with the contained write user from the grants
// script: table, view and runs; a swap that readers never see half done; a failed run
// that leaves the last table; and a user that cannot write outside the output schema.

const SA_PASSWORD = 'Collector-test-1';
let container: StartedTestContainer;
let admin: sql.ConnectionPool;
let writer: OutputWriter;
let port: number;

const pool = (user: string, password: string) => new sql.ConnectionPool({ server: '127.0.0.1', port, user, password, database: 'shop', options: { trustServerCertificate: true }, requestTimeout: 60_000 }).connect();

beforeAll(async () => {
  container = await new LoopbackContainer('mcr.microsoft.com/mssql/server:2022-latest', 'mssql-out')
    .withLoopbackPorts(1433)
    .withEnvironment({ ACCEPT_EULA: 'Y', MSSQL_SA_PASSWORD: SA_PASSWORD, MSSQL_PID: 'Developer' })
    .withResourcesQuota({ memory: 2, cpu: 2 })
    .withWaitStrategy(Wait.forLogMessage(/Recovery is complete/))
    .withStartupTimeout(240_000)
    .start();
  port = container.getMappedPort(1433);
  const master = await new sql.ConnectionPool({ server: '127.0.0.1', port, user: 'sa', password: SA_PASSWORD, database: 'master', options: { trustServerCertificate: true }, requestTimeout: 60_000 }).connect();
  for (const s of ["EXEC sp_configure 'contained database authentication', 1", 'RECONFIGURE', 'CREATE DATABASE shop', 'ALTER DATABASE shop SET CONTAINMENT = PARTIAL']) await master.request().batch(s);
  await master.close();
  admin = await pool('sa', SA_PASSWORD);
  await admin.request().batch('CREATE TABLE dbo.orders (id int)');
  const script = sqlServerOutputGrants('metrics_out', 'metrics_writer').replace(':password', "'Writer-pw-1'");
  for (const line of script.split('\n').filter((l) => !l.startsWith('--'))) await admin.request().batch(line);
  writer = new SqlServerOutputWriter({ host: '127.0.0.1', port, database: 'shop', auth: { type: 'sql', user: 'metrics_writer', password: 'Writer-pw-1' }, trustServerCertificate: true, schema: 'metrics_out' });
}, 300_000);

afterAll(async () => {
  await admin?.close();
  await container?.stop();
});

const q = async (text: string) => (await admin.request().query(text)).recordset as Array<Record<string, unknown>>;

describe('SQL Server SQL destination', { timeout: 120_000 }, () => {
  it('writes the table, the view and a runs row', async () => {
    const result = sampleResult();
    const receipt = await writer.write(result, sampleLedger(result), ctx());
    expect(receipt).toMatchObject({ kind: 'sql', location: 'shop.metrics_out.pl_support_load', rows: 4 });
    const rows = await q('SELECT tier, tickets, CAST(revenue AS varchar(20)) AS revenue, active, CONVERT(varchar(10), day, 23) AS day, updated_at FROM metrics_out.v_support_load ORDER BY tickets DESC');
    expect(rows[0]).toEqual({ tier: 'free', tickets: '120', revenue: '1200.50', active: true, day: '2026-12-01', updated_at: new Date('2026-12-01T10:00:00Z') });
    const types = await q("SELECT DATA_TYPE AS t FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'metrics_out' AND TABLE_NAME = 'pl_support_load' ORDER BY ORDINAL_POSITION");
    expect(types.map((r) => r['t'])).toEqual(['nvarchar', 'bigint', 'float', 'decimal', 'bit', 'date', 'datetimeoffset']);
    expect(await q(`SELECT status, row_count, column_count FROM metrics_out.runs WHERE run_id = '${result.run}'`)).toEqual([{ status: 'ok', row_count: '4', column_count: 7 }]);
  });

  it('swaps atomically: a reader polling the view sees the old rows or the new ones, never a part', async () => {
    const first = sampleResult();
    await writer.write(first, sampleLedger(first), ctx());
    const big = { ...sampleResult(), rows: Array.from({ length: 20_000 }, (_, i) => [`t${i}`, i, i / 2, '1.00', true, '2026-12-01', '2026-12-01T00:00:00.000Z'] as Array<string | number | boolean | null>) };
    const reader = await pool('sa', SA_PASSWORD);
    const seen = new Set<number>();
    let done = false;
    const poll = (async () => {
      while (!done) seen.add((await reader.request().query('SELECT COUNT(*) AS n FROM metrics_out.v_support_load')).recordset[0].n as number);
    })();
    await writer.write(big, sampleLedger(big), ctx());
    done = true;
    await poll;
    seen.add((await reader.request().query('SELECT COUNT(*) AS n FROM metrics_out.v_support_load')).recordset[0].n as number);
    await reader.close();
    expect([...seen].every((n) => n === 4 || n === 20_000)).toBe(true);
    expect(seen.has(20_000)).toBe(true);
    expect(await q("SELECT name FROM sys.tables WHERE SCHEMA_NAME(schema_id) = 'metrics_out' AND name LIKE '%[_][_]%'")).toEqual([]);
  });

  it('leaves the last table in place when a run fails, and keeps values out of the error', async () => {
    const before = await q('SELECT COUNT(*) AS n FROM metrics_out.v_support_load');
    const bad = { ...sampleResult(), columns: [{ name: 'tier', type: 'VARCHAR' }, { name: 'd', type: 'DATE' }], rows: [['a', '2026-01-01'], ['b', CANARY]] };
    const err = await writer.write(bad, sampleLedger(bad), ctx()).catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'write_failed' });
    expect((err as Error).message).not.toContain(CANARY);
    expect(await q('SELECT COUNT(*) AS n FROM metrics_out.v_support_load')).toEqual(before);
  });

  it('gives the write user no way into other schemas', async () => {
    const w = await pool('metrics_writer', 'Writer-pw-1');
    await expect(w.request().batch('CREATE TABLE dbo.leak (x int)')).rejects.toThrow(/permission|denied/i);
    await expect(w.request().batch('INSERT INTO dbo.orders VALUES (1)')).rejects.toThrow(/permission|denied/i);
    await expect(w.request().batch('SELECT * FROM dbo.orders')).rejects.toThrow(/permission|denied/i);
    // The driver reports the last of two errors; the first is the permission error.
    const err = (await w.request().batch('CREATE SCHEMA other').catch((e: unknown) => e)) as { message: string; precedingErrors?: Array<{ message: string }> };
    expect([err.message, ...(err.precedingErrors ?? []).map((e) => e.message)].join(' ')).toMatch(/permission/i);
    await w.close();
  });
});
