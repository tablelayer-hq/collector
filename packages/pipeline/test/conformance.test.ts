import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCases, runCase } from '../src/index.ts';
import { FIXTURES, fixtureKey, plainDuck } from './helpers.ts';

// The conformance suite: every case in fixtures/pipelines gives exactly the expected
// ledger and result. Most cases are red fixtures: inputs where plain SQL loses rows
// quietly, and the ledger has to show where each row went or fail the run.

const cases = await loadCases(FIXTURES);

describe('conformance fixtures', () => {
  it('has a case for every row-loss guard', () => {
    expect(cases.map((c) => c.name)).toEqual(
      expect.arrayContaining(['not-in-null-list', 'not-in-null-subquery', 'not-in-subquery-sql', 'unknown-category', 'unused-filter-value', 'join-key-format', 'join-fanout', 'failed-cast', 'truncated-fetch', 'time-window', 'aggregate-nulls', 'mixed-currencies', 'deleted-records', 'support-load-by-usage-tier']),
    );
  });

  for (const c of cases) {
    it(`${c.name}: ${c.description.split('.')[0]}`, async () => {
      const got = await runCase(c, await fixtureKey());
      const expected = JSON.parse(await readFile(join(c.dir, 'expected.json'), 'utf8')) as unknown;
      expect(got).toEqual(expected);
      for (const [id, step] of Object.entries(got.ledger.steps)) {
        if (step.conservation === 'unverifiable') continue;
        // Every step accounts for its rows, unless its guard stopped the run first.
        if (got.ledger.failure?.step !== id) expect(step.conservation, id).toBe('holds');
      }
    });
  }
});

describe('NOT IN with NULLs: plain SQL loses rows, the runner accounts for them', () => {
  it('list form: x NOT IN (…) silently drops the rows where x is NULL', async () => {
    const c = cases.find((x) => x.name === 'not-in-null-list')!;
    const rows = c.inputs.streams!['src.subscriptions']!.pages.flat() as Array<Record<string, unknown>>;
    const db = await plainDuck({ subs: rows });
    const plain = await db.rows(`SELECT id FROM subs WHERE status NOT IN ('canceled')`);
    db.close();
    // 6 rows: 1 canceled, 2 NULL. Plain SQL returns 3 and says nothing about the 2 NULLs.
    expect(plain).toHaveLength(3);
    const got = await runCase(c, await fixtureKey());
    const step = got.ledger.steps['not_canceled']!;
    expect(step).toMatchObject({ rows_in: 6, rows_out: 3, dropped: { predicate_false: 1, null_predicate: 2 } });
  });

  it('subquery form: x NOT IN (SELECT y …) returns no rows at all when a y is NULL', async () => {
    const c = cases.find((x) => x.name === 'not-in-null-subquery')!;
    const customers = c.inputs.streams!['src.customers']!.pages.flat() as Array<Record<string, unknown>>;
    const blocked = c.inputs.streams!['src.refunds']!.pages.flat() as Array<Record<string, unknown>>;
    const db = await plainDuck({ customers, blocked });
    const plain = await db.rows(`SELECT id FROM customers WHERE email NOT IN (SELECT email FROM blocked)`);
    db.close();
    expect(plain).toHaveLength(0);
    const got = await runCase(c, await fixtureKey());
    expect(got.result!.rows.map((r) => r[0])).toEqual(['c1', 'c3', 'c4']);
    expect(got.ledger.steps['allowed']).toMatchObject({ rows_in: 4, rows_out: 3, dropped: { predicate_false: 1 }, counts: { list_nulls_ignored: 1, kept_null_predicate: 1 } });
  });

  it('subquery form in raw SQL is refused before it runs', async () => {
    const got = await runCase(cases.find((x) => x.name === 'not-in-subquery-sql')!, await fixtureKey());
    expect(got.ledger.failure).toMatchObject({ step: 'allowed', code: 'not_in_subquery' });
    expect(got.result).toBeNull();
  });
});
