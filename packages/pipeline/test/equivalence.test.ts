import { describe, expect, it } from 'vitest';
import { loadCases, runCase } from '../src/index.ts';
import { FIXTURES, fixtureKey, plainDuck } from './helpers.ts';

// The worked example against hand-written reference SQL over the same recorded rows:
// the runner's result equals the reference, and every row the reference drops is in
// the ledger under a reason.

type Rec = Record<string, unknown>;

describe('worked example: support load by usage tier', () => {
  it('equals the reference SQL, and the ledger accounts for what the reference drops', async () => {
    const c = (await loadCases(FIXTURES)).find((x) => x.name === 'support-load-by-usage-tier')!;
    const s = (k: string) => c.inputs.streams![k]!.pages.flat() as Rec[];
    const db = await plainDuck({
      subs: s('stripe.subscriptions').map((r) => ({ customer: r['customer'], status: r['status'] })),
      customers: s('stripe.customers').map((r) => ({ id: r['id'], email: r['email'], account_id: (r['metadata'] as Rec)['account_id'] ?? null })),
      contacts: s('intercom.contacts').map((r) => ({ id: r['id'], email: r['email'] })),
      convs: s('intercom.conversations').map((r) => ({ id: r['id'], contact_id: ((r['contacts'] as { contacts: Rec[] }).contacts[0]?.['id'] as string | undefined) ?? null, created_at: r['created_at'] })),
      usage: c.inputs.queries!['app_pg.usage']!.rows,
    });
    const window = `to_timestamp(created_at::BIGINT) >= TIMESTAMPTZ '2026-11-15 00:00:00+00' AND to_timestamp(created_at::BIGINT) < TIMESTAMPTZ '2026-12-15 00:00:00+00'`;
    const reference = await db.rows(`
      WITH paying AS (SELECT customer FROM subs WHERE status IN ('active', 'past_due')),
      pc AS (SELECT c.id AS customer_id, nullif(lower(trim(c.email)), '') AS email_key, c.account_id FROM paying p JOIN customers c ON c.id = p.customer),
      ct AS (SELECT id, nullif(lower(trim(email)), '') AS email_key FROM contacts),
      cv AS (SELECT v.id AS conversation_id, ct.email_key FROM convs v LEFT JOIN ct ON ct.id = v.contact_id WHERE ${window}),
      tier AS (SELECT account_id, CASE WHEN events_30d::BIGINT >= 100000 THEN 'high' WHEN events_30d::BIGINT >= 1000 THEN 'medium' ELSE 'low' END AS usage_tier FROM usage)
      SELECT coalesce(t.usage_tier, 'unknown') AS usage_tier, count(DISTINCT pc.customer_id) AS customers, count(DISTINCT cv.conversation_id) AS conversations
      FROM pc LEFT JOIN tier t ON t.account_id = pc.account_id LEFT JOIN cv ON cv.email_key = pc.email_key
      GROUP BY 1 ORDER BY 1`);
    const dropped = (await db.rows(`SELECT
        (SELECT count(*) FROM subs WHERE NOT (status IN ('active', 'past_due'))) AS not_paying,
        (SELECT count(*) FROM subs WHERE status IS NULL) AS null_status,
        (SELECT count(*) FROM convs WHERE NOT (${window})) AS out_of_window`))[0]!;
    db.close();

    const got = await runCase(c, await fixtureKey());
    expect(got.ledger.status).toBe('ok');
    expect(got.result!.rows).toEqual(reference.map((r) => [r['usage_tier'], Number(r['customers']), Number(r['conversations']), Number(r['conversations']) / Number(r['customers'])]));
    const steps = got.ledger.steps;
    expect(steps['paying']!.dropped['predicate_false'] ?? 0).toBe(Number(dropped['not_paying']));
    expect(steps['paying']!.dropped['null_predicate'] ?? 0).toBe(Number(dropped['null_status']));
    expect(steps['convs']!.dropped['out_of_window']).toBe(Number(dropped['out_of_window']));
    // What the reference does not say: the customer with no usage row, and the conversation with no contact.
    expect(got.result!.rows.find((r) => r[0] === 'unknown')).toBeTruthy();
    expect(steps['cust_tier']!.counts['unmatched_no_match']).toBe(1);
    expect(steps['convs_by_email']!.counts['unmatched_null_key']).toBe(1);
    expect(got.ledger.window).toEqual({ from: '2026-11-15T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z' });
  });
});
