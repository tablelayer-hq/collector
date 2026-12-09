import type { SampleCheckInput, SampleCheckResult, SampleExpr } from '@ctx/protocol';
import type { z } from 'zod';

// Sampled checks for API-backed definitions: the definition's filter tree and
// aggregate evaluated over records read in this process. Only counts leave; no value
// does. Comparisons follow SQL: a null on either side is unknown, and unknown rows
// do not match.

type Input = z.infer<typeof SampleCheckInput>;
type Result = z.infer<typeof SampleCheckResult>;
type Props = Record<string, unknown>;
type Tri = boolean | null;

class TypeMismatch extends Error {}

const num = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};

/** Orders two values the way the literal's type asks; a value that cannot take that type is a type mismatch. */
function compare(value: unknown, literal: string | number | boolean): number {
  if (typeof literal === 'number') {
    const n = num(value);
    if (n === null) throw new TypeMismatch(`expected a number, got ${typeof value}`);
    return n - literal;
  }
  if (typeof literal === 'boolean') {
    const b = typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : null;
    if (b === null) throw new TypeMismatch(`expected a boolean, got ${typeof value}`);
    return Number(b) - Number(literal);
  }
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text < literal ? -1 : text > literal ? 1 : 0;
}

const likeRegex = (pattern: string, flags: string) =>
  new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.')}$`, `s${flags}`);

function evaluate(e: SampleExpr, r: Props): Tri {
  switch (e.op) {
    case 'and': {
      let unknown = false;
      for (const a of e.args) {
        const v = evaluate(a, r);
        if (v === false) return false;
        if (v === null) unknown = true;
      }
      return unknown ? null : true;
    }
    case 'or': {
      let unknown = false;
      for (const a of e.args) {
        const v = evaluate(a, r);
        if (v === true) return true;
        if (v === null) unknown = true;
      }
      return unknown ? null : false;
    }
    case 'not': {
      const v = evaluate(e.arg, r);
      return v === null ? null : !v;
    }
    case 'is_null':
    case 'not_null': {
      const isNull = r[e.field] === null || r[e.field] === undefined;
      return e.op === 'is_null' ? isNull : !isNull;
    }
  }
  const v = r[e.field];
  if (v === null || v === undefined) return null;
  switch (e.op) {
    case '=':
      return compare(v, e.value) === 0;
    case '<>':
      return compare(v, e.value) !== 0;
    case '<':
      return compare(v, e.value) < 0;
    case '<=':
      return compare(v, e.value) <= 0;
    case '>':
      return compare(v, e.value) > 0;
    case '>=':
      return compare(v, e.value) >= 0;
    case 'in':
    case 'not_in': {
      const hit = e.values.some((x) => compare(v, x) === 0);
      return e.op === 'in' ? hit : !hit;
    }
    case 'between':
      return compare(v, e.low) >= 0 && compare(v, e.high) <= 0;
    case 'like':
    case 'not_like':
    case 'ilike':
    case 'not_ilike': {
      const hit = likeRegex(e.pattern, e.op.includes('ilike') ? 'i' : '').test(String(v));
      return e.op.startsWith('not') ? !hit : hit;
    }
  }
}

export function runSampleCheck(records: Props[], input: Input): Result {
  const sampled = records.length;
  const seen = new Set(records.flatMap((r) => Object.keys(r)));
  const missingFields = input.fields.filter((f) => !seen.has(f));
  const fail = (errorClass: NonNullable<Result['errorClass']>, message: string, matched = 0): Result => ({ status: 'fail', errorClass, message, sampled, matched, missingFields });
  if (sampled === 0) return fail('other', 'the stream returned no records to check');
  if (missingFields.length) return fail('unknown_object', `not in the sampled records: ${missingFields.join(', ')}`);
  let matched: Props[];
  try {
    matched = input.where ? records.filter((r) => evaluate(input.where!, r) === true) : records;
  } catch (err) {
    if (err instanceof TypeMismatch) return fail('type', `filter: ${err.message}`);
    throw err;
  }
  const agg = input.aggregate;
  if (agg?.field && (agg.fn === 'sum' || agg.fn === 'avg')) {
    const bad = matched.filter((r) => r[agg.field!] !== null && r[agg.field!] !== undefined && num(r[agg.field!]) === null).length;
    if (bad) return fail('type', `${agg.fn} over ${agg.field}: ${bad} of ${matched.length} matching records are not numbers`, matched.length);
  }
  return { status: 'pass', sampled, matched: matched.length, missingFields };
}
