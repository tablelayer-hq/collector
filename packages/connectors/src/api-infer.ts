import type { LogicalType } from '@ctx/protocol';
import type { RawField } from '@ctx/policy';

// Field inference for API streams. An API has no catalog, so the collector reads a
// bounded sample of records and derives fields, types and statistics from it.
// Records stay in memory; only RawField reaches the redactor.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DEPTH = 2;
const TOP_K = 51;

type Scalar = string | number | boolean;

function typeOfValue(v: unknown): LogicalType | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  if (typeof v === 'string') {
    if (ISO_DATE.test(v)) return 'date';
    if (ISO_TIMESTAMP.test(v)) return 'timestamp';
    if (UUID.test(v)) return 'uuid';
    return 'string';
  }
  if (Array.isArray(v)) return 'array';
  return 'json';
}

/** Widen two observed types to one that holds both. */
function widen(a: LogicalType | null, b: LogicalType | null): LogicalType | null {
  if (a === null) return b;
  if (b === null || a === b) return a;
  const pair = new Set([a, b]);
  if (pair.has('integer') && pair.has('number')) return 'number';
  if (pair.has('date') && pair.has('timestamp')) return 'timestamp';
  if ([...pair].every((t) => t === 'string' || t === 'uuid' || t === 'date' || t === 'timestamp')) return 'string';
  return 'json';
}

/** Flatten nested objects into dotted paths, up to two levels; deeper objects stay json. */
export function flatten(record: Record<string, unknown>, prefix = '', depth = 0, out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(record)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && depth < MAX_DEPTH) flatten(v as Record<string, unknown>, key, depth + 1, out);
    else out[key] = v;
  }
  return out;
}

export interface InferredStream {
  fields: RawField[];
  rows: Array<Record<string, unknown>>;
}

export function inferFields(records: Array<Record<string, unknown>>, withValues: boolean): InferredStream {
  const rows = records.map((r) => flatten(r));
  const names: string[] = [];
  const seen = new Set<string>();
  for (const r of rows)
    for (const k of Object.keys(r))
      if (!seen.has(k)) {
        seen.add(k);
        names.push(k);
      }
  const fields = names.map((name, ordinal): RawField => {
    let logical: LogicalType | null = null;
    let nulls = 0;
    let lengthSum = 0;
    let lengthN = 0;
    const counts = new Map<Scalar, number>();
    let min: string | number | null = null;
    let max: string | number | null = null;
    for (const r of rows) {
      const v = r[name];
      if (v === null || v === undefined) {
        nulls++;
        continue;
      }
      logical = widen(logical, typeOfValue(v));
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        counts.set(v, (counts.get(v) ?? 0) + 1);
        if (typeof v === 'string') {
          lengthSum += v.length;
          lengthN++;
        }
        if (typeof v !== 'boolean') {
          if (min === null || v < min) min = v;
          if (max === null || v > max) max = v;
        }
      }
    }
    const type = logical ?? 'other';
    const nativeType = type === 'json' || type === 'array' ? type : `json:${type}`;
    const scalar = type !== 'json' && type !== 'array';
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_K);
    const field: RawField = {
      name,
      ordinal,
      nativeType,
      logicalType: type,
      nullable: nulls > 0 || rows.some((r) => !(name in r)),
      comment: null,
      rowCount: rows.length,
      stats: rows.length
        ? { nullFraction: nulls / rows.length, distinctCount: scalar ? counts.size : null, avgLength: lengthN ? lengthSum / lengthN : null, quality: 'sampled' }
        : null,
    };
    if (withValues && scalar) {
      if (min !== null && max !== null && type !== 'string' && type !== 'uuid') field.range = { min, max };
      field.topValues = top.map(([v, n]) => ({ v, n }));
      field.samples = top.slice(0, 20).map(([v]) => v);
    }
    return field;
  });
  return { fields, rows };
}
