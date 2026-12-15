import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import type { PipelineRunResult } from '@ctx/protocol';
import { qi } from '../sql.ts';
import { outputColumns, type OutputColumn } from './columns.ts';

// Parquet and CSV files of a result, for the Blob and Fabric writers. The pipeline's
// own session is locked with no file access, so the file is written by a second DuckDB
// session that holds only the final table and runs no pipeline SQL: it may write into
// one fresh directory under the collector's state and nowhere else, then is locked
// (plan §2.5, proved in spike S1).

export type FileFormat = 'parquet' | 'csv';

/** The DuckDB type a result column is rebuilt with in the export session. */
function exportType(c: OutputColumn): string {
  switch (c.type) {
    case 'integer':
      return c.wide ? 'HUGEINT' : 'BIGINT';
    case 'double':
      return 'DOUBLE';
    case 'decimal':
      return `DECIMAL(${c.precision ?? 18},${c.scale ?? 3})`;
    case 'boolean':
      return 'BOOLEAN';
    case 'date':
      return 'DATE';
    case 'timestamp':
      return c.zoned ? 'TIMESTAMP WITH TIME ZONE' : 'TIMESTAMP';
    default:
      return 'VARCHAR';
  }
}

/**
 * Writes the result as one file and returns its bytes. `workDir` is a directory the
 * collector owns (under its state); the session gets a fresh directory inside it,
 * removed afterwards.
 */
export async function exportResult(result: PipelineRunResult, format: FileFormat, workDir: string): Promise<Uint8Array> {
  const columns = outputColumns(result);
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(workDir, 'export-'));
  const instance = await DuckDBInstance.create(':memory:', { autoload_known_extensions: 'false', autoinstall_known_extensions: 'false', allow_community_extensions: 'false', max_temp_directory_size: '0B', threads: '1' });
  const conn = await instance.connect();
  try {
    // The order matters: the directory first, then no other file access, then the lock.
    await conn.run(`SET allowed_directories = ['${dir.replace(/'/g, "''")}/']`);
    await conn.run('SET enable_external_access = false');
    await conn.run("SET TimeZone = 'UTC'");
    await conn.run('SET lock_configuration = true');
    // Values arrive as text and are cast once, so every type follows the same rules.
    await conn.run(`CREATE TABLE raw (${columns.map((c) => `${qi(c.name)} VARCHAR`).join(', ')})`);
    const appender = await conn.createAppender('raw');
    for (const row of result.rows) {
      for (let i = 0; i < columns.length; i++) {
        const v = row[i];
        if (v === null || v === undefined) appender.appendNull();
        else appender.appendVarchar(String(v));
      }
      appender.endRow();
    }
    appender.flushSync();
    appender.closeSync();
    await conn.run(`CREATE TABLE result AS SELECT ${columns.map((c) => `CAST(${qi(c.name)} AS ${exportType(c)}) AS ${qi(c.name)}`).join(', ')} FROM raw`);
    const file = join(dir, `result.${format}`);
    await conn.run(`COPY result TO '${file.replace(/'/g, "''")}' (${format === 'parquet' ? 'FORMAT parquet, COMPRESSION zstd' : 'FORMAT csv, HEADER true'})`);
    return new Uint8Array(await readFile(file));
  } finally {
    conn.closeSync();
    instance.closeSync();
    await rm(dir, { recursive: true, force: true });
  }
}
