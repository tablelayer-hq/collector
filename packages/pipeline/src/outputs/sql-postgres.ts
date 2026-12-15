import pg from 'pg';
import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { cellValue, outputColumns, outputSlug, runSummary, type OutputColumn } from './columns.ts';
import { DestinationError, type OutputWriter, type WriteContext, type WriteReceipt } from './destination.ts';

// The `sql` destination on Postgres: the result as table `<schema>.pl_<slug>` in the
// customer's own database, with a stable view `<schema>.v_<slug>` over it and one row
// per run in `<schema>.runs` (counts and status only). Each run fills a staging table,
// then swaps it in by renames in the same transaction, so readers see the old table or
// the new one, never a half-written one. The writer logs in with its own role, never
// the read source's, which may create objects in the output schema and nowhere else
// (`postgresOutputGrants`).

export interface PostgresWriterOptions {
  connectionString: string;
  /** The output schema; the writer touches nothing outside it. */
  schema: string;
  statementTimeoutMs?: number | undefined;
  connectTimeoutMs?: number | undefined;
}

export const SQL_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const qi = (s: string) => `"${s.replace(/"/g, '""')}"`;

function pgType(c: OutputColumn): string {
  switch (c.type) {
    case 'integer':
      return c.wide ? 'numeric(39,0)' : 'bigint';
    case 'double':
      return 'double precision';
    case 'decimal':
      return `numeric(${c.precision ?? 18},${c.scale ?? 3})`;
    case 'boolean':
      return 'boolean';
    case 'date':
      return 'date';
    case 'timestamp':
      return c.zoned ? 'timestamptz' : 'timestamp';
    case 'json':
      return 'jsonb';
    default:
      return 'text';
  }
}

/**
 * The script an admin runs once to create the writer's role and schema. `:password`,
 * `:database` and the schema are filled in by hand. On Postgres 14 and older, also
 * revoke CREATE on schema public from PUBLIC, which those versions grant by default.
 */
export function postgresOutputGrants(schema: string, role = `${schema}_writer`): string {
  if (!SQL_NAME.test(schema) || !SQL_NAME.test(role)) throw new Error('schema and role must be plain lower-case names');
  return [
    `-- Write login for pipeline results: may create and replace objects in ${schema} only.`,
    `CREATE ROLE ${role} LOGIN PASSWORD :password;`,
    `GRANT CONNECT ON DATABASE :database TO ${role};`,
    `CREATE SCHEMA IF NOT EXISTS ${schema};`,
    `GRANT USAGE, CREATE ON SCHEMA ${schema} TO ${role};`,
    `-- Readers (a BI login) see every table and view the writer makes:`,
    `-- GRANT USAGE ON SCHEMA ${schema} TO <reader>;`,
    `-- ALTER DEFAULT PRIVILEGES FOR ROLE ${role} IN SCHEMA ${schema} GRANT SELECT ON TABLES TO <reader>;`,
  ].join('\n');
}

export class PostgresOutputWriter implements OutputWriter {
  readonly kind = 'sql' as const;
  private readonly opts: PostgresWriterOptions;

  constructor(opts: PostgresWriterOptions) {
    if (!SQL_NAME.test(opts.schema)) throw new Error('sql schema must be a plain lower-case name');
    this.opts = opts;
  }

  origins(): string[] {
    // A URL, or key=value pairs (host=… port=…).
    const cs = this.opts.connectionString;
    if (/^postgres(ql)?:\/\//.test(cs)) {
      const url = new URL(cs.replace(/^postgresql:/, 'postgres:'));
      return [`postgres://${url.hostname || 'localhost'}:${url.port || '5432'}`];
    }
    const kv = (k: string) => new RegExp(`(?:^|\\s)${k}=([^\\s]+)`).exec(cs)?.[1];
    return [`postgres://${kv('host') ?? 'localhost'}:${kv('port') ?? '5432'}`];
  }

  async write(result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const columns = outputColumns(result);
    const slug = outputSlug(ctx.pipeline.id);
    const s = qi(this.opts.schema);
    const name = `pl_${slug}`;
    const [table, staging, old, view] = [name, `${name}__stg`, `${name}__old`, `v_${slug}`].map((n) => `${s}.${qi(n)}`) as [string, string, string, string];
    const client = new pg.Client({ connectionString: this.opts.connectionString, application_name: 'metadata-collector-results', connectionTimeoutMillis: this.opts.connectTimeoutMs ?? 15_000 });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(this.opts.statementTimeoutMs ?? 120_000)}`);
      // One writer per pipeline at a time; a second run waits for the first to commit.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${this.opts.schema}.${name}`]);
      await client.query(`CREATE TABLE IF NOT EXISTS ${s}.runs (
        run_id text PRIMARY KEY, pipeline text NOT NULL, version integer NOT NULL, table_name text NOT NULL, status text NOT NULL,
        row_count bigint NOT NULL, column_count integer NOT NULL, warnings integer NOT NULL,
        started_at timestamptz NOT NULL, finished_at timestamptz NOT NULL, written_at timestamptz NOT NULL DEFAULT now())`);
      await client.query(`DROP TABLE IF EXISTS ${staging}`);
      await client.query(`CREATE TABLE ${staging} (${columns.map((c) => `${qi(c.name)} ${pgType(c)}`).join(', ')})`);
      // Batches stay under the 65,535 bind parameters of one statement.
      const per = Math.max(1, Math.floor(30_000 / columns.length));
      for (let i = 0; i < result.rows.length; i += per) {
        ctx.signal.throwIfAborted();
        const batch = result.rows.slice(i, i + per);
        const values: unknown[] = [];
        const tuples = batch.map((row) => `(${columns.map((c, j) => {
          values.push(pgValue(row[j] ?? null, c));
          return `$${values.length}::${pgType(c)}`;
        }).join(', ')})`);
        await client.query(`INSERT INTO ${staging} VALUES ${tuples.join(', ')}`, values);
      }
      // The swap: the old table steps aside, the staging table takes its name, the view
      // follows it. CREATE OR REPLACE keeps views the customer built on ours; when the
      // columns changed it cannot, and the view is dropped and made again.
      // Locks in the order a reader takes them (the view, then the table under it), so
      // a query on the view waits for the swap instead of deadlocking with it.
      const { rows: present } = await client.query<{ v: string | null }>('SELECT to_regclass($1) AS v', [`${s}.${qi(`v_${slug}`)}`]);
      if (present[0]?.v) await client.query(`LOCK TABLE ${view} IN ACCESS EXCLUSIVE MODE`);
      await client.query(`DROP TABLE IF EXISTS ${old}`);
      await client.query(`ALTER TABLE IF EXISTS ${table} RENAME TO ${qi(`${name}__old`)}`);
      await client.query(`ALTER TABLE ${staging} RENAME TO ${qi(name)}`);
      await client.query('SAVEPOINT view_swap');
      try {
        await client.query(`CREATE OR REPLACE VIEW ${view} AS SELECT * FROM ${table}`);
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT view_swap');
        await client.query(`DROP VIEW IF EXISTS ${view}`);
        await client.query(`CREATE VIEW ${view} AS SELECT * FROM ${table}`);
      }
      await client.query(`DROP TABLE IF EXISTS ${old}`);
      const sum = runSummary(result, ledger, ctx.pipeline);
      await client.query(
        `INSERT INTO ${s}.runs (run_id, pipeline, version, table_name, status, row_count, column_count, warnings, started_at, finished_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (run_id) DO NOTHING`,
        [sum.run, sum.pipeline, sum.version, name, sum.status, sum.rows, sum.columns, sum.warnings, sum.startedAt, sum.finishedAt],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      // Postgres error messages name objects and SQLSTATEs; a value from a row can appear
      // in a cast error, so only the code and the first words go into the error.
      const e = err as { code?: string; message?: string };
      throw new DestinationError('write_failed', `postgres ${this.opts.schema}.${name}: ${e.code ? `SQLSTATE ${e.code}` : (e.message ?? String(err)).split(/[:"']/)[0]!.slice(0, 120)}`);
    } finally {
      await client.end().catch(() => undefined);
    }
    return { destination: 'sql', kind: 'sql', location: `${this.opts.schema}.${name}`, rows: result.rows.length };
  }
}

function pgValue(v: string | number | boolean | null, c: OutputColumn): unknown {
  const x = cellValue(v, c);
  if (x === null) return null;
  return c.type === 'json' ? JSON.stringify(typeof x === 'string' ? safeJson(x) : x) : x;
}

/** A json column holds JSON text; text that does not parse is stored as a JSON string. */
function safeJson(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return s;
  }
}
