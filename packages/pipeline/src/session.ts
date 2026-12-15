import { DuckDBInstance, DuckDBScalarFunction, StatementType, VARCHAR, type DuckDBConnection } from '@duckdb/node-api';
import type { ColumnType } from '@ctx/protocol';
import { DUCK_TYPES, qi } from './sql.ts';

// One in-memory DuckDB database per run, locked down before any data goes in: no
// files, no network, no extensions, no configuration changes. Only the runner puts
// data in, through the appender. The configuration order matters: the temp directory
// cannot be set once external access is off, and the zone is pinned to UTC (DuckDB
// defaults to the host's) before the lock, so a window never depends on the host.

export interface SessionOptions {
  memoryLimitMb: number;
  threads: number;
  /** A directory under the state dir to spill to; without one, a query over the memory cap fails. */
  spillDir?: string | undefined;
}

export class MemoryLimitError extends Error {}

export class PipelineSession {
  private readonly instance: DuckDBInstance;
  readonly conn: DuckDBConnection;

  private constructor(instance: DuckDBInstance, conn: DuckDBConnection) {
    this.instance = instance;
    this.conn = conn;
  }

  static async open(options: SessionOptions): Promise<PipelineSession> {
    const config: Record<string, string> = {
      ...(options.spillDir ? { temp_directory: options.spillDir } : {}),
      enable_external_access: 'false',
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
      allow_community_extensions: 'false',
      memory_limit: `${Math.floor(options.memoryLimitMb)}MB`,
      threads: String(Math.max(1, Math.floor(options.threads))),
      ...(options.spillDir ? {} : { max_temp_directory_size: '0B' }),
    };
    const instance = await DuckDBInstance.create(':memory:', config);
    const conn = await instance.connect();
    // TimeZone belongs to the built-in ICU extension, so it is set here, then everything is locked.
    await conn.run("SET GLOBAL TimeZone = 'UTC'");
    await conn.run('SET GLOBAL lock_configuration = true');
    conn.registerScalarFunction(
      DuckDBScalarFunction.create({
        name: 'ctx_nfkc',
        returnType: VARCHAR,
        parameterTypes: [VARCHAR],
        mainFunction: (_info, input, output) => {
          const v = input.getColumnVector(0);
          for (let i = 0; i < input.rowCount; i++) {
            const s = v.getItem(i);
            output.setItem(i, typeof s === 'string' ? s.normalize('NFKC') : null);
          }
          output.flush();
        },
      }),
    );
    return new PipelineSession(instance, conn);
  }

  async run(sql: string): Promise<void> {
    try {
      await this.conn.run(sql);
    } catch (err) {
      throw classify(err);
    }
  }

  async rows(sql: string): Promise<Array<Record<string, unknown>>> {
    try {
      const reader = await this.conn.runAndReadAll(sql);
      return reader.getRowObjectsJS() as Array<Record<string, unknown>>;
    } catch (err) {
      throw classify(err);
    }
  }

  /** One row of numbers (counts and sums), with BIGINT and DECIMAL turned into numbers. */
  async counts(sql: string): Promise<Record<string, number>> {
    const [row] = await this.rows(sql);
    return Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, num(v)]));
  }

  async count(table: string, where = 'TRUE'): Promise<number> {
    return (await this.counts(`SELECT count(*) AS n FROM ${qi(table)} __t WHERE ${where}`))['n'] ?? 0;
  }

  async columns(table: string): Promise<Array<{ name: string; type: string }>> {
    const rows = await this.rows(`DESCRIBE ${qi(table)}`);
    return rows.map((r) => ({ name: String(r['column_name']), type: String(r['column_type']) }));
  }

  /** Loads rows of text (NULL for missing) into a new all-VARCHAR table through the appender. */
  async loadText(table: string, columns: string[], rows: Iterable<Array<string | null>>): Promise<void> {
    await this.run(`CREATE TABLE ${qi(table)} (${columns.map((c) => `${qi(c)} VARCHAR`).join(', ')})`);
    const appender = await this.conn.createAppender(table);
    try {
      for (const row of rows) {
        for (const v of row) {
          if (v === null) appender.appendNull();
          else appender.appendVarchar(v);
        }
        appender.endRow();
      }
      appender.flushSync();
    } finally {
      appender.closeSync();
    }
  }

  /** Only one SELECT statement, reading only the given tables (opaque `sql` steps). */
  async checkSelect(sql: string, allowedTables: string[]): Promise<string | null> {
    try {
      const statements = await this.conn.extractStatements(sql);
      if (statements.count !== 1) return 'one_statement';
      const prepared = await statements.prepare(0);
      if (prepared.statementType !== StatementType.SELECT) return 'select_only';
      const tables = this.conn.getTableNames(sql, false);
      const allowed = new Set(allowedTables);
      if (tables.some((t) => !allowed.has(t))) return 'undeclared_input';
      return null;
    } catch (err) {
      // Files, URLs and extensions fail when the statement binds, before anything runs.
      return /Permission Error|disabled by configuration/i.test((err as Error).message) ? 'external_access' : 'invalid_sql';
    }
  }

  interrupt(): void {
    this.conn.interrupt();
  }

  close(): void {
    this.conn.closeSync();
    this.instance.closeSync();
  }
}

export const duckType = (t: ColumnType): string => DUCK_TYPES[t];

export function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (v === null || v === undefined) return 0;
  const n = Number(typeof v === 'object' ? String(v) : v);
  return Number.isFinite(n) ? n : 0;
}

function classify(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (/^Out of Memory Error/.test(message)) return new MemoryLimitError(message);
  return err instanceof Error ? err : new Error(message);
}
