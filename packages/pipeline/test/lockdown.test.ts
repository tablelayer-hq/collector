import { describe, expect, it } from 'vitest';
import { PipelineSession, recordedSources, runPipeline } from '../src/index.ts';

// The run's DuckDB has no files, no network, no extensions and a locked
// configuration. An opaque sql step that tries any of them fails the run.

const pipeline = (sql: string) => ({
  protocol: 'ctx.pipeline/1',
  id: 'pl:lockdown',
  version: 1,
  sources: { src: { kind: 'api', connector: 'x' } },
  steps: [
    { id: 't', op: 'fetch', source: 'src', stream: 't', columns: { '$.id': { name: 'id', type: 'text' } } },
    { id: 'x', op: 'sql', inputs: ['t'], sql },
    { id: 'report', op: 'report', input: 'x', columns: ['id'] },
  ],
  output: { step: 'report', destinations: ['local'] },
});
const sources = recordedSources({ streams: { 'src.t': { pages: [[{ id: 'a' }]] } } });

describe('DuckDB lockdown', () => {
  it.each([
    ['read_csv over HTTP', "SELECT * FROM read_csv('http://127.0.0.1:9/x.csv')", 'external_access'],
    ['read_csv of a local file', "SELECT * FROM read_csv('/etc/passwd')", 'external_access'],
    ['read_parquet from S3', "SELECT * FROM read_parquet('s3://bucket/x.parquet')", 'external_access'],
    ['INSTALL httpfs', 'INSTALL httpfs', 'select_only'],
    ['LOAD httpfs', 'LOAD httpfs', 'select_only'],
    ['COPY … TO', "COPY t TO '/tmp/pipeline-leak.csv'", 'external_access'],
    ['ATTACH', "ATTACH '/tmp/pipeline-leak.db'", 'select_only'],
    ['SET', "SET memory_limit = '64GB'", 'select_only'],
    ['two statements', 'SELECT id FROM t; SELECT 1 AS id', 'one_statement'],
    ['a table that is not an input', 'SELECT c0 AS id FROM __raw_t', 'undeclared_input'],
  ])('%s fails the run', async (_name, sql, code) => {
    const { ledger, result } = await runPipeline(pipeline(sql), { sources, allowUnsigned: true });
    expect(ledger.status).toBe('failed');
    expect(ledger.failure).toMatchObject({ step: 'x', code });
    expect(result).toBeNull();
  });

  it('refuses file, network, extension and configuration access in the session itself', async () => {
    const s = await PipelineSession.open({ memoryLimitMb: 128, threads: 1 });
    try {
      for (const sql of [
        "SELECT * FROM read_csv('http://127.0.0.1:9/x.csv')",
        "SELECT * FROM read_text('/etc/hostname')",
        "SELECT * FROM glob('/etc/*')",
        'INSTALL httpfs',
        'LOAD httpfs',
        "COPY (SELECT 1) TO '/tmp/pipeline-leak.csv'",
        "ATTACH '/tmp/pipeline-leak.db'",
        "EXPORT DATABASE '/tmp/pipeline-leak'",
        'SET enable_external_access = true',
        "SET memory_limit = '64GB'",
        'SET lock_configuration = false',
        "SET TimeZone = 'Asia/Tokyo'",
        "CREATE SECRET s (TYPE s3, KEY_ID 'x', SECRET 'y')",
      ]) {
        await expect(s.run(sql), sql).rejects.toThrow();
      }
      expect((await s.rows("SELECT current_setting('TimeZone') AS tz"))[0]!['tz']).toBe('UTC');
    } finally {
      s.close();
    }
  });

  it('a query over the memory limit fails the run with memory_limit instead of spilling', async () => {
    const big = { ...pipeline("SELECT id || repeat('x', 200) || i AS id FROM t, range(2000000) r(i) ORDER BY 1"), limits: { maxMemoryMb: 64 } };
    const { ledger } = await runPipeline(big, { sources, allowUnsigned: true, threads: 1 });
    expect(ledger.failure).toMatchObject({ step: 'x', guard: 'limits', code: 'memory_limit' });
  });
});
