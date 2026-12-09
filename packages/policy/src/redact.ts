import { levelRank, type FieldClass, type Level, type LogicalType, type PayloadField } from '@ctx/protocol';
import { classifyField } from './classify.ts';
import type { FieldDecision } from './resolve.ts';
import { matchValuePattern } from './classify.ts';

// Redaction pipeline per field: only properties allowed at the
// effective level and class are copied into the payload record.

export interface RawField {
  name: string;
  ordinal: number;
  nativeType: string;
  logicalType: LogicalType;
  nullable: boolean;
  comment: string | null;
  stats?: { nullFraction: number | null; distinctCount: number | null; avgLength: number | null; quality: 'exact' | 'sampled' | 'estimated' } | null;
  range?: { min: string | number; max: string | number } | null;
  topValues?: Array<{ v: string | number | boolean; n: number }> | null;
  samples?: Array<string | number | boolean> | null;
  rowCount?: number | null;
}

export const TOP_VALUES_MAX_DISTINCT = 50;
export const TOP_VALUES_MAX_AVG_LENGTH = 40;
export const SAMPLES_MAX = 20;
const COMMENT_MAX = 500;

const atLeast = (level: Level, min: Level) => levelRank(level) >= levelRank(min);
const isTemporal = (t: LogicalType) => t === 'date' || t === 'timestamp' || t === 'time';
const isNumeric = (t: LogicalType) => t === 'integer' || t === 'number';

export function redactComment(comment: string | null): string | null {
  if (comment === null) return null;
  const tokens = comment.split(/\s+/);
  if (tokens.some((t) => matchValuePattern(t.replace(/[.,;:()]+$/, '')))) return '[redacted by pattern]';
  return comment.length > COMMENT_MAX ? `${comment.slice(0, COMMENT_MAX)}…` : comment;
}

export interface RedactResult {
  field: PayloadField | null; // null when denyName omits the field entirely
  class: FieldClass;
}

export function redactField(raw: RawField, decision: FieldDecision): RedactResult {
  const distinctRatio = raw.stats?.distinctCount != null && raw.rowCount ? raw.stats.distinctCount / raw.rowCount : null;
  const classification = classifyField({
    name: raw.name,
    nativeType: raw.nativeType,
    logicalType: raw.logicalType,
    avgLength: raw.stats?.avgLength ?? null,
    distinctRatio,
    values: [...(raw.topValues ?? []).map((t) => t.v), ...(raw.samples ?? [])],
    ...(decision.classOverride ? { override: decision.classOverride } : {}),
  });
  const cls = classification.class;
  if (decision.denyName) return { field: null, class: cls };

  const level = decision.level;
  let disclosed: Level = 'L0';
  const field: PayloadField = {
    name: raw.name,
    ordinal: raw.ordinal,
    nativeType: raw.nativeType,
    logicalType: raw.logicalType,
    nullable: raw.nullable,
    comment: redactComment(raw.comment),
    stats: null,
    range: null,
    topValues: null,
    samples: null,
    class: cls,
    disclosed: 'L0',
  };

  if (atLeast(level, 'L1') && raw.stats) {
    field.stats = { ...raw.stats };
    disclosed = 'L1';
  }

  if (raw.range && cls === 'none' && !decision.deny) {
    if (isTemporal(raw.logicalType) && atLeast(level, 'L1')) {
      field.range = { ...raw.range };
      if (levelRank(disclosed) < 1) disclosed = 'L1';
    } else if (isNumeric(raw.logicalType) && atLeast(level, 'L2')) {
      field.range = { ...raw.range };
      disclosed = 'L2';
    }
  }

  const distinct = raw.stats?.distinctCount ?? Number.POSITIVE_INFINITY;
  const avgLength = raw.stats?.avgLength ?? Number.POSITIVE_INFINITY;
  if (
    raw.topValues &&
    raw.topValues.length > 0 &&
    atLeast(level, 'L2') &&
    cls === 'none' &&
    !decision.deny &&
    distinct <= TOP_VALUES_MAX_DISTINCT &&
    avgLength <= TOP_VALUES_MAX_AVG_LENGTH
  ) {
    field.topValues = raw.topValues.slice(0, TOP_VALUES_MAX_DISTINCT).map((t) => ({ ...t }));
    disclosed = 'L2';
  }

  if (raw.samples && raw.samples.length > 0 && level === 'L3' && decision.allowSamples && cls === 'none' && !decision.deny) {
    field.samples = raw.samples.slice(0, SAMPLES_MAX);
    disclosed = 'L3';
  }

  field.disclosed = disclosed;
  return { field, class: cls };
}
