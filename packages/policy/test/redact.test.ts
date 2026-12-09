import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Policy, type SnapshotPart } from '@ctx/protocol';
import { EffectivePolicy, classifyField, redactField, scrubLiterals, validatePart, type RawField } from '../src/index.ts';

const raw = (over: Partial<RawField>): RawField => ({
  name: 'status', ordinal: 1, nativeType: 'text', logicalType: 'string', nullable: false, comment: null,
  stats: { nullFraction: 0, distinctCount: 4, avgLength: 8, quality: 'exact' },
  range: null, topValues: [{ v: 'completed', n: 10 }, { v: 'refunded', n: 2 }], samples: null, ...over,
});
const decision = (level: 'L0' | 'L1' | 'L2' | 'L3', extra = {}) => ({ level, deny: false, denyName: false, allowSamples: false, matchedRules: [], ...extra });

describe('classifier', () => {
  it('classifies by name and by values', () => {
    expect(classifyField({ name: 'email', nativeType: 'text', logicalType: 'string' }).class).toBe('pii.direct');
    expect(classifyField({ name: 'contact', nativeType: 'text', logicalType: 'string', values: ['a@b.com', 'c@d.org', 'x'] }).class).toBe('pii.direct');
    expect(classifyField({ name: 'notes', nativeType: 'text', logicalType: 'string' }).class).toBe('free_text');
    expect(classifyField({ name: 'status', nativeType: 'text', logicalType: 'string', values: ['completed'] }).class).toBe('none');
    expect(classifyField({ name: 'api_key', nativeType: 'text', logicalType: 'string' }).class).toBe('secret');
  });
});

describe('redaction', () => {
  it('ships top values only at L2 for unclassified low-cardinality fields', () => {
    expect(redactField(raw({}), decision('L2')).field?.topValues).toHaveLength(2);
    expect(redactField(raw({}), decision('L1')).field?.topValues).toBeNull();
    expect(redactField(raw({ name: 'email', topValues: [{ v: 'a@b.com', n: 1 }] }), decision('L2')).field?.topValues).toBeNull();
    expect(redactField(raw({}), decision('L2', { deny: true })).field?.topValues).toBeNull();
    expect(redactField(raw({ stats: { nullFraction: 0, distinctCount: 51, avgLength: 3, quality: 'exact' } }), decision('L2')).field?.topValues).toBeNull();
  });
  it('omits denied names entirely', () => {
    expect(redactField(raw({}), decision('L0', { denyName: true })).field).toBeNull();
  });
  it('never ships a value of a classified field, for any input (I3 property)', () => {
    const canary = fc.string({ minLength: 6, maxLength: 12 }).map((s) => `CANARY_${s}`);
    fc.assert(
      fc.property(canary, fc.constantFrom('email', 'notes', 'password', 'ssn', 'iban'), fc.constantFrom('L0', 'L1', 'L2', 'L3' as const), (c, name, level) => {
        const out = redactField(raw({ name, topValues: [{ v: c, n: 1 }], samples: [c], range: { min: c, max: c } }), decision(level, { allowSamples: true }));
        expect(JSON.stringify(out.field)).not.toContain(c);
      }),
    );
  });
  it('redacts comments that contain value patterns', () => {
    expect(redactField(raw({ comment: 'Owner is jane@example.com' }), decision('L0')).field?.comment).toBe('[redacted by pattern]');
  });
});

describe('validator', () => {
  const policy = new EffectivePolicy(Policy.parse({ level: 'L1', rules: [{ match: 'wh/*/*#email', deny: true }] }));
  const part = (field: object): SnapshotPart => ({
    schema: 'ctx.snapshot/1', source: 'wh', part: 0, namespaces: [], lineage: [], usage: [], artifacts: [],
    datasets: [{ namespace: ['s'], name: 't', kind: 'table', rowCount: 1, rowCountQuality: 'exact', comment: null, freshnessAt: null, keys: { primary: [], unique: [], foreign: [] }, fields: [{ ...redactField(raw({}), decision('L0')).field!, ...field }] }],
  });
  it('rejects content above the policy level', () => {
    expect(validatePart(part({}), policy)).toEqual([]);
    expect(validatePart(part({ topValues: [{ v: 'x', n: 1 }], disclosed: 'L2' }), policy).map((v) => v.rule)).toContain('disclosed_above_policy');
    expect(validatePart(part({ topValues: [{ v: 'x', n: 1 }] }), policy).map((v) => v.rule)).toContain('disclosed_below_content');
  });
});

describe('scrubLiterals', () => {
  it('removes literals from driver errors', () => {
    const s = scrubLiterals(`invalid input syntax for type integer: 'jane@example.com' near 123456789 in "orders"`);
    expect(s).not.toContain('jane');
    expect(s).not.toContain('123456789');
    expect(s).toContain('"orders"');
  });
});
