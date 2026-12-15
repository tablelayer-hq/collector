import sql from 'mssql';
import { sqlServerOptions, type SqlServerAuth } from '@ctx/connectors';
import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { SQL_RESOURCE, tokenTenant, type TokenCredential } from './azure/index.ts';
import { cellValue, outputColumns, outputSlug, runSummary, type OutputColumn } from './columns.ts';
import { DestinationError, type OutputWriter, type WriteContext, type WriteReceipt } from './destination.ts';
import { SQL_NAME } from './sql-postgres.ts';

// The `sql` destination on SQL Server, Azure SQL Database or Managed Instance, and a
// Fabric Warehouse: table `<schema>.pl_<slug>`, view `<schema>.v_<slug>` and
// `<schema>.runs`, as on Postgres. A staging table is filled and renamed into place
// with sp_rename in one transaction, so readers see the old table or the new one. The
// writer has its own login or Entra user (the install's managed identity on Azure SQL),
// allowed to create and alter objects in the output schema only
// (`sqlServerOutputGrants`). A Fabric Warehouse takes `flavor: 'fabric'`: no nvarchar,
// datetimeoffset or enforced keys there, and no application locks.

export type SqlServerWriterAuth = SqlServerAuth | { type: 'managedIdentity'; credential: TokenCredential };

export interface SqlServerWriterOptions {
  host: string;
  port?: number | undefined;
  database: string;
  auth: SqlServerWriterAuth;
  encrypt?: boolean | undefined;
  trustServerCertificate?: boolean | undefined;
  schema: string;
  flavor?: 'sqlserver' | 'fabric' | undefined;
  statementTimeoutMs?: number | undefined;
  connectTimeoutMs?: number | undefined;
}

const qi = (s: string) => `[${s.replace(/]/g, ']]')}]`;
const lit = (s: string) => `N'${s.replace(/'/g, "''")}'`;

function msType(c: OutputColumn, fabric: boolean): string {
  switch (c.type) {
    case 'integer':
      return c.wide ? 'decimal(38,0)' : 'bigint';
    case 'double':
      return 'float';
    case 'decimal':
      return `decimal(${Math.min(38, c.precision ?? 18)},${Math.min(c.scale ?? 3, 38)})`;
    case 'boolean':
      return 'bit';
    case 'date':
      return 'date';
    case 'timestamp':
      return fabric ? 'datetime2(6)' : c.zoned ? 'datetimeoffset(7)' : 'datetime2(7)';
    default:
      return fabric ? 'varchar(8000)' : 'nvarchar(max)';
  }
}

/** A bound parameter for one cell: typed where the driver keeps the value exact, else text the server converts. */
function msParam(v: string | number | boolean | null, c: OutputColumn, fabric: boolean): { type: sql.ISqlType | (() => sql.ISqlType); value: unknown } {
  const x = cellValue(v, c);
  switch (c.type) {
    case 'integer':
      return c.wide || typeof x === 'string' ? { type: sql.NVarChar(60), value: x === null ? null : String(x) } : { type: sql.BigInt, value: x };
    case 'double':
      return { type: sql.Float, value: x };
    case 'boolean':
      return { type: sql.Bit, value: x };
    case 'timestamp':
      return { type: fabric ? sql.DateTime2(6) : c.zoned ? sql.DateTimeOffset(7) : sql.DateTime2(7), value: x === null ? null : new Date(String(x).replace(' ', 'T')) };
    default:
      // decimal and date as text, converted by the server without going through a double.
      return { type: sql.NVarChar(sql.MAX), value: x === null ? null : String(x) };
  }
}

/**
 * The script an admin runs once in the target database. `:password` is filled in by
 * hand. With the install's managed identity instead of a password, use
 * `CREATE USER [<identity name>] FROM EXTERNAL PROVIDER`.
 */
export function sqlServerOutputGrants(schema: string, user = `${schema}_writer`): string {
  if (!SQL_NAME.test(schema) || !SQL_NAME.test(user)) throw new Error('schema and user must be plain lower-case names');
  return [
    `-- Write user for pipeline results: may create, replace and fill objects in ${schema} only.`,
    `CREATE SCHEMA ${qi(schema)};`,
    `CREATE USER ${qi(user)} WITH PASSWORD = :password;   -- or FROM EXTERNAL PROVIDER for an Entra identity`,
    `GRANT CREATE TABLE, CREATE VIEW TO ${qi(user)};          -- usable only in schemas it may alter`,
    `GRANT ALTER, SELECT, INSERT, DELETE ON SCHEMA::${qi(schema)} TO ${qi(user)};`,
    `-- Readers (a BI login): GRANT SELECT ON SCHEMA::${qi(schema)} TO [<reader>];`,
  ].join('\n');
}

export class SqlServerOutputWriter implements OutputWriter {
  readonly kind = 'sql' as const;
  private readonly opts: SqlServerWriterOptions;

  constructor(opts: SqlServerWriterOptions) {
    if (!SQL_NAME.test(opts.schema)) throw new Error('sql schema must be a plain lower-case name');
    this.opts = opts;
  }

  origins(): string[] {
    return [`sqlserver://${this.opts.host}:${this.opts.port ?? 1433}`];
  }

  /** Entra sign-ins only: the tenant of the token the writer uses. A SQL login has none. */
  get tenantId(): (() => Promise<string>) | undefined {
    const a = this.opts.auth;
    if (a.type === 'managedIdentity') return async () => tokenTenant(await a.credential.getToken(SQL_RESOURCE)) ?? '';
    if (a.type === 'entraServicePrincipal') return async () => a.tenantId;
    if (a.type === 'entraToken') return async () => tokenTenant(a.token) ?? '';
    return undefined;
  }

  private async connect(): Promise<sql.ConnectionPool> {
    const a = this.opts.auth;
    const auth: SqlServerAuth = a.type === 'managedIdentity' ? { type: 'entraToken', token: await a.credential.getToken(SQL_RESOURCE) } : a;
    const config = sqlServerOptions({
      host: this.opts.host,
      port: this.opts.port,
      database: this.opts.database,
      auth,
      encrypt: this.opts.encrypt,
      trustServerCertificate: this.opts.trustServerCertificate,
      statementTimeoutMs: this.opts.statementTimeoutMs ?? 120_000,
      connectTimeoutMs: this.opts.connectTimeoutMs ?? 15_000,
    });
    return new sql.ConnectionPool({ ...config, pool: { max: 1, min: 0 }, options: { ...config.options, appName: 'metadata-collector-results' } }).connect();
  }

  async write(result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const fabric = this.opts.flavor === 'fabric';
    const columns = outputColumns(result);
    const slug = outputSlug(ctx.pipeline.id);
    const schema = this.opts.schema;
    const name = `pl_${slug}`;
    const obj = (n: string) => `${qi(schema)}.${qi(n)}`;
    const [table, staging, old, view, runs] = [name, `${name}__stg`, `${name}__old`, `v_${slug}`, 'runs'].map(obj) as [string, string, string, string, string];
    const pool = await this.connect();
    const tx = new sql.Transaction(pool);
    let begun = false;
    try {
      await tx.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
      begun = true;
      const run = (text: string, params: Array<{ type: sql.ISqlType | (() => sql.ISqlType); value: unknown }> = []) => {
        const req = new sql.Request(tx);
        params.forEach((p, i) => req.input(`p${i}`, p.type, p.value));
        return req.query(text);
      };
      const exists = (o: string, type: 'U' | 'V') => `OBJECT_ID(${lit(o)}, '${type}') IS NOT NULL`;
      // One writer per pipeline at a time; a second run waits for the first to commit.
      if (!fabric) await run(`EXEC sp_getapplock @Resource = ${lit(`${schema}.${name}`)}, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 60000`);
      const text = fabric ? 'varchar(200)' : 'nvarchar(200)';
      await run(`IF NOT ${exists(runs, 'U')} CREATE TABLE ${runs} (
        run_id ${text} NOT NULL, pipeline ${text} NOT NULL, version int NOT NULL, table_name ${text} NOT NULL, status ${text} NOT NULL,
        row_count bigint NOT NULL, column_count int NOT NULL, warnings int NOT NULL,
        started_at datetime2(6) NOT NULL, finished_at datetime2(6) NOT NULL, written_at datetime2(6) NOT NULL)`);
      await run(`IF ${exists(staging, 'U')} DROP TABLE ${staging}`);
      await run(`CREATE TABLE ${staging} (${columns.map((c) => `${qi(c.name)} ${msType(c, fabric)} NULL`).join(', ')})`);
      // A statement takes at most 2,100 parameters and 1,000 rows of VALUES.
      const per = Math.max(1, Math.min(1000, Math.floor(2000 / columns.length)));
      for (let i = 0; i < result.rows.length; i += per) {
        ctx.signal.throwIfAborted();
        const params: Array<{ type: sql.ISqlType | (() => sql.ISqlType); value: unknown }> = [];
        const tuples = result.rows.slice(i, i + per).map((row) => `(${columns.map((c, j) => {
          params.push(msParam(row[j] ?? null, c, fabric));
          return `@p${params.length - 1}`;
        }).join(', ')})`);
        await run(`INSERT INTO ${staging} VALUES ${tuples.join(', ')}`, params);
      }
      // The swap, inside the transaction. The view is altered first, so the writer holds
      // its schema lock before the table's, in the order a reader takes them: a query
      // on the view waits for the commit instead of deadlocking with the renames.
      await run(`EXEC(${lit(`CREATE OR ALTER VIEW ${view} AS SELECT * FROM ${staging}`)})`);
      await run(`IF ${exists(old, 'U')} DROP TABLE ${old}`);
      await run(`IF ${exists(table, 'U')} EXEC sp_rename ${lit(table)}, ${lit(`${name}__old`)}`);
      await run(`EXEC sp_rename ${lit(staging)}, ${lit(name)}`);
      await run(`EXEC(${lit(`CREATE OR ALTER VIEW ${view} AS SELECT * FROM ${table}`)})`);
      await run(`IF ${exists(old, 'U')} DROP TABLE ${old}`);
      const s = runSummary(result, ledger, ctx.pipeline);
      await run(
        `INSERT INTO ${runs} (run_id, pipeline, version, table_name, status, row_count, column_count, warnings, started_at, finished_at, written_at)
         VALUES (@p0, @p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8, @p9, SYSUTCDATETIME())`,
        [
          { type: sql.NVarChar(200), value: s.run },
          { type: sql.NVarChar(200), value: s.pipeline },
          { type: sql.Int, value: s.version },
          { type: sql.NVarChar(200), value: name },
          { type: sql.NVarChar(200), value: s.status },
          { type: sql.BigInt, value: s.rows },
          { type: sql.Int, value: s.columns },
          { type: sql.Int, value: s.warnings },
          { type: sql.DateTime2(6), value: new Date(s.startedAt) },
          { type: sql.DateTime2(6), value: new Date(s.finishedAt) },
        ],
      );
      await tx.commit();
    } catch (err) {
      if (begun) await tx.rollback().catch(() => undefined);
      // Conversion errors can quote a value; only the error number goes into the message.
      const e = err as { number?: number; code?: string; message?: string };
      throw new DestinationError('write_failed', `sqlserver ${schema}.${name}: ${e.number ? `error ${e.number}` : e.code ? e.code : (e.message ?? String(err)).split(/[:"']/)[0]!.slice(0, 120)}`);
    } finally {
      await pool.close().catch(() => undefined);
    }
    return { destination: 'sql', kind: 'sql', location: `${this.opts.database}.${schema}.${name}`, rows: result.rows.length };
  }
}
