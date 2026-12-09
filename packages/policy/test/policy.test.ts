import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Policy, type PolicyInput } from '@ctx/protocol';
import { CompiledPolicy, EffectivePolicy, compilePattern } from '../src/index.ts';

const pol = (p: PolicyInput) => Policy.parse(p);
const t = (namespace: string[], dataset: string, field?: string) => ({ source: 'warehouse', namespace, dataset, ...(field ? { field } : {}) });

describe('match grammar', () => {
  it('matches namespaces by segment prefix', () => {
    const p = compilePattern('warehouse/ANALYTICS/DIM_CUSTOMER#EMAIL');
    expect(p.matches(t(['ANALYTICS', 'CORE'], 'DIM_CUSTOMER', 'EMAIL'))).toBe(true);
    expect(p.matches(t(['ANALYTICSX'], 'DIM_CUSTOMER', 'EMAIL'))).toBe(false);
    expect(compilePattern('warehouse/HR/*').matches(t(['HR', 'PAYROLL'], 'X', 'Y'))).toBe(true);
  });
  it('is case-insensitive unless =', () => {
    expect(compilePattern('*/*/*#*email*').matches(t(['a'], 'b', 'USER_EMAIL'))).toBe(true);
    expect(compilePattern('=*/*/*#*email*').matches(t(['a'], 'b', 'USER_EMAIL'))).toBe(false);
  });
});

describe('resolution', () => {
  it('deny wins over a more specific allow', () => {
    const p = new CompiledPolicy(pol({ rules: [{ match: 'warehouse/HR/*', deny: true }, { match: 'warehouse/HR/EMP#ID', level: 'L2' }] }));
    expect(p.decide(t(['HR'], 'EMP', 'ID'))).toMatchObject({ level: 'L0', deny: true });
  });
  it('most specific level applies, ties to the lower', () => {
    const p = new CompiledPolicy(pol({ level: 'L2', rules: [{ match: 'warehouse/A/*', level: 'L1' }, { match: 'warehouse/A/T', level: 'L2' }, { match: 'warehouse/A/T', level: 'L0' }] }));
    expect(p.decide(t(['A'], 'T', 'f')).level).toBe('L0');
    expect(p.decide(t(['A'], 'U', 'f')).level).toBe('L1');
    expect(p.decide(t(['B'], 'U', 'f')).level).toBe('L2');
  });
  it('L3 needs allowSamples', () => {
    const p = new CompiledPolicy(pol({ level: 'L3' }));
    expect(p.decide(t(['A'], 'T', 'f')).level).toBe('L2');
  });
  it('effective policy is never looser than either side', () => {
    const lv = fc.constantFrom('L0', 'L1', 'L2', 'L3' as const);
    fc.assert(
      fc.property(lv, lv, fc.boolean(), fc.boolean(), (a, b, da, db) => {
        const server = pol({ level: a, rules: [{ match: 'warehouse/*', ...(da ? { deny: true } : {}) }] });
        const local = pol({ level: b, rules: [{ match: 'warehouse/*', ...(db ? { deny: true } : {}) }] });
        const eff = new EffectivePolicy(server, local).decide(t(['x'], 'y', 'z'));
        const s = new CompiledPolicy(server).decide(t(['x'], 'y', 'z'));
        const l = new CompiledPolicy(local).decide(t(['x'], 'y', 'z'));
        const rank = (x: string) => ['L0', 'L1', 'L2', 'L3'].indexOf(x);
        expect(rank(eff.level)).toBeLessThanOrEqual(Math.min(rank(s.level), rank(l.level)));
        if (da || db) expect(eff.deny).toBe(true);
      }),
    );
  });
});
