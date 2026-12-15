import type { ColumnType, PipelineExpr, ValueExpr } from '@ctx/protocol';

// SQL text for DuckDB. Identifiers are restricted by the schema (lower-case,
// digits, `_`) and still quoted; literals are escaped here and nowhere else.

export const qi = (name: string): string => `"${name.replace(/"/g, '""')}"`;
/** A column of the row alias every step query reads its input through. */
export const col = (name: string): string => `__t.${qi(name)}`;

export function lit(v: string | number | boolean | null): string {
  if (v === null) return 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('non-finite number literal');
    return Number.isInteger(v) ? String(v) : `${v}::DOUBLE`;
  }
  return `'${v.replace(/'/g, "''")}'`;
}

export const DUCK_TYPES: Record<ColumnType, string> = {
  text: 'VARCHAR',
  integer: 'INTEGER',
  bigint: 'BIGINT',
  double: 'DOUBLE',
  decimal: 'DECIMAL(38,9)',
  boolean: 'BOOLEAN',
  date: 'DATE',
  timestamp: 'TIMESTAMPTZ',
  json: 'VARCHAR',
};

/**
 * Text to a column type, NULL when it does not convert (the caller counts those).
 * Timestamps also take Unix seconds or milliseconds, as APIs send them.
 */
export function castText(text: string, type: ColumnType): string {
  switch (type) {
    case 'text':
    case 'json':
      return text;
    case 'timestamp':
      return `(CASE WHEN regexp_full_match(${text}, '-?[0-9]{1,11}') THEN to_timestamp(TRY_CAST(${text} AS BIGINT)) WHEN regexp_full_match(${text}, '-?[0-9]{12,14}') THEN to_timestamp(TRY_CAST(${text} AS BIGINT) / 1000.0) ELSE TRY_CAST(${text} AS TIMESTAMPTZ) END)`;
    case 'date':
      return `COALESCE(TRY_CAST(${text} AS DATE), CAST(TRY_CAST(${text} AS TIMESTAMPTZ) AS DATE))`;
    case 'integer':
    case 'bigint':
      // '12.0' and '1e3' are whole numbers in JSON; anything with a fraction is a failed cast.
      return `(CASE WHEN TRY_CAST(${text} AS DOUBLE) = trunc(TRY_CAST(${text} AS DOUBLE)) THEN TRY_CAST(TRY_CAST(${text} AS DOUBLE) AS ${DUCK_TYPES[type]}) END)`;
    case 'boolean':
      return `TRY_CAST(${text} AS BOOLEAN)`;
    default:
      return `TRY_CAST(${text} AS ${DUCK_TYPES[type]})`;
  }
}

/** Params resolved to SQL literals of their declared type. */
export type ParamValues = Record<string, { sql: string; value: string | number | boolean }>;

function scalarOrParam(v: string | number | boolean | { param: string }, params: ParamValues): string {
  if (typeof v === 'object') {
    const p = params[v.param];
    if (!p) throw new Error(`unbound param ${v.param}`);
    return p.sql;
  }
  return lit(v);
}

/**
 * A predicate as SQL with three-valued logic. `not_in` over another step is an
 * anti-join (`NOT EXISTS`), never `NOT IN (subquery)`: a NULL in the other step's
 * column must not empty the result. NULLs there are ignored and counted by the caller.
 */
export function compileExpr(e: PipelineExpr, params: ParamValues, field: (name: string) => string = col): string {
  switch (e.op) {
    case 'and':
    case 'or':
      return `(${e.args.map((a) => compileExpr(a, params, field)).join(e.op === 'and' ? ' AND ' : ' OR ')})`;
    case 'not':
      return `(NOT ${compileExpr(e.arg, params, field)})`;
    case 'is_null':
      return `(${field(e.field)} IS NULL)`;
    case 'not_null':
      return `(${field(e.field)} IS NOT NULL)`;
    case '=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return `(${field(e.field)} ${e.op} ${scalarOrParam(e.value, params)})`;
    case 'between':
      return `(${field(e.field)} BETWEEN ${scalarOrParam(e.low, params)} AND ${scalarOrParam(e.high, params)})`;
    case 'like':
    case 'not_like':
    case 'ilike':
    case 'not_ilike': {
      const op = { like: 'LIKE', not_like: 'NOT LIKE', ilike: 'ILIKE', not_ilike: 'NOT ILIKE' }[e.op];
      return `(CAST(${field(e.field)} AS VARCHAR) ${op} ${lit(e.pattern)})`;
    }
    case 'in':
    case 'not_in': {
      if ('values' in e) return `(${field(e.field)} ${e.op === 'in' ? 'IN' : 'NOT IN'} (${e.values.map(lit).join(', ')}))`;
      const other = `__s.${qi(e.from.field)}`;
      const exists = `EXISTS (SELECT 1 FROM ${qi(e.from.step)} __s WHERE ${other} = ${field(e.field)})`;
      return `(CASE WHEN ${field(e.field)} IS NULL THEN NULL ELSE ${e.op === 'in' ? '' : 'NOT '}${exists} END)`;
    }
  }
}

/** The predicate as 1 (true), 0 (false) or NULL (unknown), for counting. */
export const tri = (predicate: string): string => `(CASE WHEN ${predicate} THEN 1 WHEN NOT ${predicate} THEN 0 END)`;

/** A `derive` value; division by zero yields NULL and every denominator is reported for counting. */
export function compileValue(v: ValueExpr | string | number | boolean | null, params: ParamValues, denominators: string[] = [], casts: Array<{ source: string; result: string }> = []): string {
  if (v === null || typeof v !== 'object') return lit(v);
  if ('field' in v) return col(v.field);
  if ('value' in v) return lit(v.value);
  if ('param' in v) return scalarOrParam(v, params);
  if ('case' in v) {
    const whens = v.case.map((c) => `WHEN ${compileExpr(c.when, params)} THEN ${compileValue(c.then, params, denominators, casts)}`).join(' ');
    return `(CASE ${whens} ELSE ${v.else === undefined ? 'NULL' : compileValue(v.else, params, denominators, casts)} END)`;
  }
  if ('arith' in v) {
    const l = compileValue(v.left, params, denominators, casts);
    const r = compileValue(v.right, params, denominators, casts);
    if (v.arith !== '/') return `(${l} ${v.arith} ${r})`;
    denominators.push(r);
    return `(CAST(${l} AS DOUBLE) / NULLIF(CAST(${r} AS DOUBLE), 0))`;
  }
  if ('coalesce' in v) return `COALESCE(${v.coalesce.map((x) => compileValue(x, params, denominators, casts)).join(', ')})`;
  const source = compileValue(v.cast, params, denominators, casts);
  const result = castText(`CAST(${source} AS VARCHAR)`, v.to);
  casts.push({ source, result });
  return result;
}

/** Fields a predicate reads (on its own input). */
export function exprFields(e: PipelineExpr): string[] {
  if ('args' in e) return e.args.flatMap(exprFields);
  if ('arg' in e) return exprFields(e.arg);
  return [e.field];
}

/** Rejects SQL shapes whose NULL behaviour surprises: `NOT IN (SELECT …)`. */
export function sqlShapeProblem(sql: string): string | null {
  const stripped = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, ' ');
  if (/\bNOT\s+IN\s*\(\s*(SELECT|WITH|FROM|VALUES)\b/i.test(stripped)) return 'not_in_subquery';
  return null;
}
