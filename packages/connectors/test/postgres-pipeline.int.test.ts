import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresConnector } from '../src/index.ts';

// Pipeline `query` steps on Postgres: one read-only SELECT, $n parameters, a row cap
// one above the limit, and nothing written even when the SQL tries to.

let container: StartedPostgreSqlContainer;
let connector: PostgresConnector;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').withDatabase('app').start();
  const client = new pg.Client({ connectionString: container.getConnectionUri() });
  await client.connect();
  await client.query(`CREATE TABLE usage_daily (account_id int, day date, events int);
    INSERT INTO usage_daily SELECT a, current_date - d, a * d FROM generate_series(1, 20) a, generate_series(1, 40) d;
    CREATE FUNCTION wipe() RETURNS bigint LANGUAGE sql AS $$ WITH d AS (DELETE FROM usage_daily RETURNING 1) SELECT count(*) FROM d $$;`);
  await client.end();
  connector = new PostgresConnector({ connectionString: container.getConnectionUri(), statementTimeoutMs: 5_000 });
}, 180_000);

afterAll(async () => {
  await connector?.close();
  await container?.stop();
});

describe('Postgres readQuery', () => {
  it('runs one SELECT with parameters and caps the rows at maxRows + 1', async () => {
    const res = await connector.readQuery('SELECT account_id::text AS account_id, sum(events)::bigint AS events_30d FROM usage_daily WHERE day >= current_date - $1::int AND day < current_date GROUP BY account_id ORDER BY 1', [30], { maxRows: 5 });
    expect(res.columns).toEqual(['account_id', 'events_30d']);
    expect(res.rows).toHaveLength(6);
  });

  it('runs read-only: a writing statement fails and changes nothing', async () => {
    await expect(connector.readQuery('WITH d AS (DELETE FROM usage_daily RETURNING 1) SELECT count(*) FROM d', [], { maxRows: 10 })).rejects.toThrow();
    // A function that writes, called from a plain SELECT: the read-only transaction stops it.
    await expect(connector.readQuery('SELECT wipe() AS n', [], { maxRows: 10 })).rejects.toThrow(/read-only transaction/);
    await expect(connector.readQuery('SELECT 1; DELETE FROM usage_daily', [], { maxRows: 10 })).rejects.toThrow();
    const left = await connector.readQuery('SELECT count(*)::int AS n FROM usage_daily', [], { maxRows: 1 });
    expect(left.rows[0]).toEqual({ n: 800 });
  });
});
