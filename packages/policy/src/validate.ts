import { levelRank, type Level, type PayloadField, type SnapshotPart } from '@ctx/protocol';
import type { EffectivePolicy } from './resolve.ts';
import { SAMPLES_MAX, TOP_VALUES_MAX_AVG_LENGTH, TOP_VALUES_MAX_DISTINCT } from './redact.ts';

// Payload validator. Used by the collector transport before every
// send and by the server on ingest as the second line of defence.

export interface Violation {
  dataset: string;
  field: string;
  rule: string;
}

const atLeast = (level: Level, min: Level) => levelRank(level) >= levelRank(min);

function requiredLevel(f: PayloadField): Level {
  let need: Level = 'L0';
  const bump = (l: Level) => {
    if (levelRank(l) > levelRank(need)) need = l;
  };
  if (f.stats) bump('L1');
  if (f.range) bump(f.logicalType === 'integer' || f.logicalType === 'number' ? 'L2' : 'L1');
  if (f.topValues) bump('L2');
  if (f.samples) bump('L3');
  return need;
}

export function validatePart(part: SnapshotPart, policy: EffectivePolicy, opts: { serverSide?: boolean } = {}): Violation[] {
  const violations: Violation[] = [];
  for (const ds of part.datasets) {
    const dsName = [...ds.namespace, ds.name].join('.');
    for (const f of ds.fields) {
      const v = (rule: string) => violations.push({ dataset: dsName, field: f.name, rule });
      const decision = policy.decide({ source: part.source, namespace: ds.namespace, dataset: ds.name, field: f.name });
      if (decision.denyName) v('denied_name_present');
      const need = requiredLevel(f);
      if (!atLeast(f.disclosed, need)) v('disclosed_below_content');
      if (levelRank(f.disclosed) > levelRank(decision.level)) v('disclosed_above_policy');
      if (f.range && f.class !== 'none') v('range_on_classified');
      if (f.topValues) {
        if (f.class !== 'none') v('top_values_on_classified');
        if (decision.deny) v('top_values_on_denied');
        if ((f.stats?.distinctCount ?? Infinity) > TOP_VALUES_MAX_DISTINCT) v('top_values_high_cardinality');
        if ((f.stats?.avgLength ?? Infinity) > TOP_VALUES_MAX_AVG_LENGTH) v('top_values_long');
        if (f.topValues.length > TOP_VALUES_MAX_DISTINCT) v('top_values_too_many');
      }
      if (f.samples) {
        if (f.class !== 'none') v('samples_on_classified');
        if (!decision.allowSamples) v(opts.serverSide ? 'samples_not_allowlisted_on_server' : 'samples_not_allowlisted');
        if (f.samples.length > SAMPLES_MAX) v('samples_too_many');
      }
    }
  }
  return violations;
}
