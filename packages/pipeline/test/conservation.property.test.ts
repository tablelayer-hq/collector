import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { recordedSources, runPipeline } from '../src/index.ts';

// Conservation property: over random tables and random pipelines, every step's
// ledger satisfies rows_in + Σ added = rows_out + Σ dropped (or, for aggregates,
// Σ rows grouped = rows_in), measured by separate counting queries.

const val = fc.option(fc.constantFrom('a', 'b', 'B ', 'c', ''), { nil: null });
const key = fc.option(fc.integer({ min: 0, max: 5 }), { nil: null });
const num = fc.option(fc.integer({ min: -3, max: 50 }), { nil: null });
const rows = (prefix: string) => fc.array(fc.record({ k: key, v: val, n: num }), { maxLength: 25 }).map((rs) => rs.map((r, i) => ({ id: `${prefix}${i}`, ...r })));

const predicate = fc.oneof(
  fc.record({ op: fc.constantFrom('in', 'not_in'), field: fc.constant('v'), values: fc.subarray(['a', 'b', 'c', 'zz'], { minLength: 1 }) }),
  fc.record({ op: fc.constantFrom('=', '<>', '<', '>='), field: fc.constant('n'), value: fc.integer({ min: 0, max: 40 }) }),
  fc.record({ op: fc.constantFrom('is_null', 'not_null'), field: fc.constantFrom('k', 'v') }),
  fc.record({ op: fc.constantFrom('in', 'not_in'), field: fc.constant('k'), from: fc.constant({ step: 'b', field: 'k' }) }),
  fc.record({ op: fc.constant('between'), field: fc.constant('n'), low: fc.integer({ min: 0, max: 20 }), high: fc.integer({ min: 20, max: 50 }) }),
);

type Step = Record<string, unknown>;
const middle = fc.oneof(
  fc.record({ op: fc.constant('filter'), predicate, nulls: fc.constantFrom('keep', 'drop') }),
  fc.record({ op: fc.constant('join'), type: fc.constantFrom('inner', 'left', 'full', 'anti', 'semi'), cardinality: fc.constantFrom('n:1', 'n:m'), keyNulls: fc.constantFrom('drop', undefined) }),
  fc.record({ op: fc.constant('normalize'), ops: fc.constant([{ op: 'email_canonical', field: 'v' }]) }),
  fc.record({ op: fc.constant('derive'), columns: fc.constant({ ratio: { arith: '/', left: { field: 'n' }, right: { field: 'k' } } }) }),
  fc.record({ op: fc.constant('union'), distinct: fc.boolean() }),
);

function build(chain: Step[], aggregate: boolean): unknown {
  const steps: Step[] = [
    { id: 'a', op: 'fetch', source: 'src', stream: 'a', columns: { '$.id': { name: 'id', type: 'text' }, '$.k': { name: 'k', type: 'integer' }, '$.v': { name: 'v', type: 'text' }, '$.n': { name: 'n', type: 'integer' } } },
    { id: 'b', op: 'fetch', source: 'src', stream: 'b', columns: { '$.k': { name: 'k', type: 'integer' }, '$.v': { name: 'bv', type: 'text' } } },
  ];
  let prev = 'a';
  chain.forEach((m, i) => {
    const id = `s${i}`;
    const { op, ...rest } = m;
    if (op === 'join') {
      const keyNulls = rest['keyNulls'] ?? (rest['type'] === 'inner' || rest['type'] === 'semi' ? undefined : 'keep');
      steps.push({ id, op, left: prev, right: 'b', on: [{ left: 'k', right: 'k' }], type: rest['type'], cardinality: rest['cardinality'], ...(keyNulls ? { keyNulls } : {}) });
    } else if (op === 'union') {
      steps.push({ id, op, inputs: [prev, prev], distinct: rest['distinct'] });
    } else {
      steps.push({ id, op, input: prev, ...rest });
    }
    prev = id;
  });
  if (aggregate) {
    steps.push({ id: 'agg', op: 'aggregate', input: prev, groupBy: [{ field: 'v', nullAs: '(none)' }], measures: { n: { fn: 'count' }, s: { fn: 'sum', field: 'n' } }, guards: { totalsMatch: { measures: ['n'] } } });
    steps.push({ id: 'report', op: 'report', input: 'agg', columns: ['v', 'n', 's'] });
  } else {
    steps.push({ id: 'report', op: 'report', input: prev, columns: ['id'] });
  }
  return { protocol: 'ctx.pipeline/1', id: 'pl:property', version: 1, sources: { src: { kind: 'api', connector: 'x' } }, steps, output: { step: 'report', destinations: ['local'] }, guards: { defaults: { severity: 'warn' }, rowConservation: 'fail' } };
}

describe('row conservation (property)', () => {
  it('holds for every step of random pipelines over random tables', async () => {
    await fc.assert(
      fc.asyncProperty(rows('a'), rows('b'), fc.array(middle, { minLength: 1, maxLength: 4 }), fc.boolean(), async (a, b, chain, aggregate) => {
        const pipeline = build(chain as Step[], aggregate);
        const sources = recordedSources({ streams: { 'src.a': { pages: [a] }, 'src.b': { pages: [b] } } });
        const { ledger } = await runPipeline(pipeline, { sources, allowUnsigned: true, threads: 1, memoryLimitMb: 256 });
        // Every generated pipeline is valid: a failure would hide the steps after it.
        expect(ledger.failure, JSON.stringify(ledger.failure)).toBeUndefined();
        for (const [id, step] of Object.entries(ledger.steps)) {
          expect(step.conservation, id).toBe('holds');
          if (step.op !== 'aggregate') {
            const sum = (o: Record<string, number>) => Object.values(o).reduce((x, y) => x + y, 0);
            expect(step.rows_in + sum(step.added), id).toBe(step.rows_out + sum(step.dropped));
          }
        }
      }),
      { numRuns: 60 },
    );
  }, 120_000);
});
