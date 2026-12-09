import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildDatasetKey, buildFieldKey, parseDatasetKey, parseFieldKey, policyPath } from '../src/keys.ts';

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

  it('keeps a namespace named _ apart from the empty namespace', () => {
    expect(buildDatasetKey('wh', [], 'x')).toBe('ds:wh/_/x');
    expect(buildDatasetKey('wh', ['_'], 'x')).toBe('ds:wh/%5F/x');
    expect(parseDatasetKey('ds:wh/_/x').namespace).toEqual([]);
    expect(parseDatasetKey('ds:wh/%5F/x').namespace).toEqual(['_']);
  });

  it('keeps the bytes of _ inside longer namespaces and in names', () => {
    expect(buildDatasetKey('wh', ['_', 'a'], 'x')).toBe('ds:wh/_.a/x');
    expect(buildDatasetKey('wh', ['a', '_'], '_')).toBe('ds:wh/a._/_');
    expect(buildDatasetKey('wh', ['__'], 'x')).toBe('ds:wh/__/x');
    expect(buildFieldKey('ds:wh/a/x', '_')).toBe('fld:ds:wh/a/x#_');
    expect(parseDatasetKey('ds:wh/_.a/x').namespace).toEqual(['_', 'a']);
  });

  it('round-trips namespaces built from _ and empty-marker look-alikes', () => {
    const seg = fc.constantFrom('_', '__', '%5F', '.', 'a');
    fc.assert(
      fc.property(fc.array(seg, { maxLength: 3 }), seg, (ns, name) => {
        expect(parseDatasetKey(buildDatasetKey('wh', ns, name))).toEqual({ source: 'wh', namespace: ns, name });
      }),
    );
  });

  it('keeps a namespace named _ apart from the empty namespace in policy paths', () => {
    expect(policyPath('wh', [], 'x', 'y')).toBe('wh/_/x#y');
    expect(policyPath('wh', ['_'], 'x', 'y')).toBe('wh/%5F/x#y');
    expect(policyPath('wh', ['_'])).toBe('wh/%5F');
  });

  it('keeps every other policy path byte for byte', () => {
    const before = (source: string, ns: readonly string[], ds?: string, f?: string) => `${source}/${ns.length === 0 ? '_' : ns.join('.')}${ds === undefined ? '' : `/${ds}`}${f === undefined ? '' : `#${f}`}`;
    fc.assert(
      fc.property(fc.array(fc.oneof(ident, fc.constant('_')), { maxLength: 3 }), fc.option(ident, { nil: undefined }), fc.option(ident, { nil: undefined }), (ns, ds, f) => {
        fc.pre(!(ns.length === 1 && ns[0] === '_'));
        expect(policyPath('wh', ns, ds, f)).toBe(before('wh', ns, ds, f));
      }),
    );
  });

  it('rejects bad source slugs', () => {
    expect(() => buildDatasetKey('Bad Slug', ['a'], 'b')).toThrow();
  });
});
