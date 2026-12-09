import { describe, expect, it } from 'vitest';
import { runSampleCheck } from '../src/sample-check.ts';

// Sampled checks: a definition's filter and aggregate over sampled records.

const deals = [
  { amount: 100, stage: 'closedwon', owner: 'a', closed_at: '2026-11-02' },
  { amount: '250.5', stage: 'closedwon', owner: null, closed_at: '2026-12-01' },
  { amount: 80, stage: 'closedlost', owner: 'b', closed_at: null },
  { amount: null, stage: 'appointmentscheduled', owner: 'c', closed_at: null },
];
const base = { stream: 'deals', sampleSize: 200 };

describe('sampled checks', () => {
  it('passes a filtered sum and counts the matching records, nulls never matching', () => {
    expect(runSampleCheck(deals, { ...base, fields: ['amount', 'stage'], where: { op: '=', field: 'stage', value: 'closedwon' }, aggregate: { fn: 'sum', field: 'amount' } })).toEqual({ status: 'pass', sampled: 4, matched: 2, missingFields: [] });
    const notA = runSampleCheck(deals, { ...base, fields: ['owner'], where: { op: 'not', arg: { op: '=', field: 'owner', value: 'a' } } });
    expect(notA.matched).toBe(2);
    const window = runSampleCheck(deals, { ...base, fields: ['closed_at', 'stage'], where: { op: 'and', args: [{ op: 'between', field: 'closed_at', low: '2026-11-01', high: '2026-11-30' }, { op: 'ilike', field: 'stage', pattern: 'CLOSED%' }] } });
    expect(window.matched).toBe(1);
    expect(runSampleCheck(deals, { ...base, fields: ['stage'], where: { op: 'not_in', field: 'stage', values: ['closedwon', 'closedlost'] } }).matched).toBe(1);
  });

  it('fails on fields the records do not have, on type mismatches and on an empty sample', () => {
    expect(runSampleCheck(deals, { ...base, fields: ['amount', 'pipeline'] })).toMatchObject({ status: 'fail', errorClass: 'unknown_object', missingFields: ['pipeline'] });
    expect(runSampleCheck(deals, { ...base, fields: ['stage'], where: { op: '>', field: 'stage', value: 5 } })).toMatchObject({ status: 'fail', errorClass: 'type' });
    expect(runSampleCheck(deals, { ...base, fields: ['stage'], aggregate: { fn: 'sum', field: 'stage' } })).toMatchObject({ status: 'fail', errorClass: 'type', matched: 4 });
    expect(runSampleCheck([], { ...base, fields: [] })).toMatchObject({ status: 'fail', sampled: 0 });
  });
});
