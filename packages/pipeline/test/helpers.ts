import { readFile } from 'node:fs/promises';
import { DuckDBInstance } from '@duckdb/node-api';

export const FIXTURES = new URL('../../../fixtures/pipelines/', import.meta.url).pathname;

export async function fixtureKey(): Promise<{ privateKeyPem: string; publicKey: string }> {
  return JSON.parse(await readFile(`${FIXTURES}fixture-key.json`, 'utf8')) as { privateKeyPem: string; publicKey: string };
}

/** A plain, unlocked DuckDB for reference queries: what hand-written SQL does with the same rows. */
export async function plainDuck(tables: Record<string, Array<Record<string, unknown>>>) {
  const db = await DuckDBInstance.create(':memory:');
  const conn = await db.connect();
  for (const [name, rows] of Object.entries(tables)) {
    const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    await conn.run(`CREATE TABLE "${name}" (${cols.map((c) => `"${c}" VARCHAR`).join(', ')})`);
    for (const r of rows) {
      await conn.run(`INSERT INTO "${name}" VALUES (${cols.map((c) => (r[c] === null || r[c] === undefined ? 'NULL' : `'${String(r[c]).replace(/'/g, "''")}'`)).join(', ')})`);
    }
  }
  return {
    rows: async (sql: string) => (await conn.runAndReadAll(sql)).getRowObjectsJS() as Array<Record<string, unknown>>,
    close: () => {
      conn.closeSync();
      db.closeSync();
    },
  };
}
