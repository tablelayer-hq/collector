import { minLevel, type FieldClass, type Level, type Policy, type PolicyRule } from '@ctx/protocol';
import { compilePattern, type CompiledPattern, type FieldTarget } from './match.ts';

// Resolution: deny wins; otherwise the most specific rule's level,
// ties to the lower level; L3 only with allowSamples; the effective policy is the
// stricter of the server and local policies, field by field.

export interface FieldDecision {
  level: Level;
  deny: boolean;
  denyName: boolean;
  allowSamples: boolean;
  classOverride?: FieldClass;
  matchedRules: string[];
}

interface CompiledRule {
  rule: PolicyRule;
  pattern: CompiledPattern;
}

export class CompiledPolicy {
  readonly policy: Policy;
  private readonly rules: CompiledRule[];

  constructor(policy: Policy) {
    this.policy = policy;
    this.rules = policy.rules.map((rule) => ({ rule, pattern: compilePattern(rule.match) }));
  }

  decide(target: FieldTarget): FieldDecision {
    const matched = this.rules.filter((r) => r.pattern.matches(target));
    const deny = matched.some((r) => r.rule.deny === true);
    const denyName = matched.some((r) => r.rule.denyName === true);
    const allowSamples = matched.some((r) => r.rule.allowSamples === true);

    let level: Level = this.policy.level;
    const withLevel = matched.filter((r) => r.rule.level !== undefined);
    if (withLevel.length > 0) {
      const rank = (r: CompiledRule) => r.pattern.specificity * 1000 + r.pattern.nsLength;
      const best = Math.max(...withLevel.map(rank));
      level = withLevel.filter((r) => rank(r) === best).map((r) => r.rule.level!).reduce(minLevel);
    }
    if (deny) level = 'L0';
    if (level === 'L3' && !allowSamples) level = 'L2';

    const classRule = matched.filter((r) => r.rule.class !== undefined).sort((a, b) => b.pattern.specificity - a.pattern.specificity)[0];
    const decision: FieldDecision = { level, deny, denyName, allowSamples, matchedRules: matched.map((r) => r.rule.match) };
    if (classRule?.rule.class) decision.classOverride = classRule.rule.class;
    return decision;
  }
}

export function combineStricter(server: FieldDecision, local: FieldDecision): FieldDecision {
  const decision: FieldDecision = {
    level: minLevel(server.level, local.level),
    deny: server.deny || local.deny,
    denyName: server.denyName || local.denyName,
    // Samples need the server allowlist and no local objection.
    allowSamples: server.allowSamples && local.allowSamples,
    matchedRules: [...server.matchedRules.map((r) => `server:${r}`), ...local.matchedRules.map((r) => `local:${r}`)],
  };
  const cls = server.classOverride ?? local.classOverride;
  if (cls) decision.classOverride = cls;
  if (decision.level === 'L3' && !decision.allowSamples) decision.level = 'L2';
  if (decision.deny) decision.level = 'L0';
  return decision;
}

/** Effective decision under one or two policies. */
export class EffectivePolicy {
  private readonly server: CompiledPolicy;
  private readonly local: CompiledPolicy | undefined;

  constructor(server: Policy, local?: Policy) {
    this.server = new CompiledPolicy(server);
    this.local = local ? new CompiledPolicy(local) : undefined;
  }

  decide(target: FieldTarget): FieldDecision {
    const s = this.server.decide(target);
    return this.local ? combineStricter(s, this.local.decide(target)) : s;
  }

  get profile(): 'catalog' | 'scan' {
    const a = this.server.policy.profile;
    const b = this.local?.policy.profile ?? a;
    return a === 'scan' && b === 'scan' ? 'scan' : 'catalog';
  }

  get scanAllowed(): boolean {
    return this.server.policy.scanAllowed && (this.local?.policy.scanAllowed ?? true);
  }

  get level(): Level {
    return this.local ? minLevel(this.server.policy.level, this.local.policy.level) : this.server.policy.level;
  }
}
