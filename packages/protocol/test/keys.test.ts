import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildDatasetKey, buildFieldKey, parseDatasetKey, parseFieldKey } from '../src/keys.ts';

const ident = fc.string({ minLength: 1, maxLength: 20, unit: 'grapheme' });

describe('keys', () => {
  it('encodes the spec example', () => {
    expect(buildDatasetKey('pg', ['shop', 'public'], 'sales.2025')).toBe('ds:pg/shop.public/sales%2E2025');
    expect(buildDatasetKey('saas', [], 'Account')).toBe('ds:saas/_/Account');
  });

  it('round-trips arbitrary identifiers case-exactly', () => {
    fc.assert(
      fc.property(fc.array(ident, { minLength: 1, maxLength: 3 }), ident, ident, (ns, name, field) => {
        const ds = buildDatasetKey('wh', ns, name);
        expect(parseDatasetKey(ds)).toEqual({ source: 'wh', namespace: ns, name });
        const fk = buildFieldKey(ds, field);
        const parsed = parseFieldKey(fk);
        expect(parsed.field).toBe(field);
        expect(parsed.datasetKey).toBe(ds);
      }),
    );
  });

  it('rejects bad source slugs', () => {
    expect(() => buildDatasetKey('Bad Slug', ['a'], 'b')).toThrow();
  });
});
