import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatasetRef, ModelJoin, RawArtifact } from '../types.ts';

// Shared pieces of the semantic-model readers (LookML, Cube, Power BI): they
// turn measures into the same artifact shape dbt metrics use, so the platform
// imports them as draft definitions, and declared joins into join hints.

export interface SemanticImport {
  artifacts: RawArtifact[];
  /** What could not be read or translated; the collector logs these. */
  warnings: string[];
}

export type Agg = 'sum' | 'count' | 'count_distinct' | 'avg' | 'min' | 'max' | 'median';

/** An aggregate over one table: `fn(expr)` with optional row filters. */
export interface Measure {
  agg: Agg;
  /** Column expression on the table, or null for COUNT(*). */
  expr: string | null;
  filters: string[];
}

export function aggregateSql(m: Measure): string {
  const e = m.expr ?? '*';
  switch (m.agg) {
    case 'count':
      return `count(${e})`;
    case 'count_distinct':
      return `count(DISTINCT ${e})`;
    case 'median':
      return `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${e})`;
    default:
      return `${m.agg}(${e})`;
  }
}

/** The aggregate with its filters folded in, for use inside a larger expression. */
export function inlineAggregate(m: Measure): string {
  if (m.filters.length === 0) return aggregateSql(m);
  const cond = m.filters.join(' AND ');
  const e = m.expr ?? '1';
  const inner = `CASE WHEN ${cond} THEN ${e} END`;
  return m.agg === 'count' && m.expr === null ? `count(${inner})` : aggregateSql({ ...m, expr: inner, filters: [] });
}

/** `SELECT <expr> FROM <table> [WHERE ...]`, the shape the platform's SQL analysis reads. */
export function selectSql(select: string, table: DatasetRef, where: string[] = []): string {
  const from = [...table.namespace.slice(-1), table.name].join('.');
  return `SELECT ${select} FROM ${from}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
}

export const measureSql = (m: Measure, table: DatasetRef) => selectSql(aggregateSql(m), table, m.filters);

const unquote = (s: string) => s.trim().replace(/^[`"[]|[`"\]]$/g, '');

/** `db.schema.table` (any quoting) to a dataset reference; null for anything that is not a plain name. */
export function tableRef(text: string): DatasetRef | null {
  const t = text.trim();
  if (!/^[\w"`[\].$-]+$/.test(t)) return null;
  const parts = t.split('.').map(unquote).filter((p) => p !== '');
  if (parts.length === 0) return null;
  return { namespace: parts.slice(0, -1), name: parts[parts.length - 1]! };
}

/** A bare column name, after the table qualifier was stripped; null for expressions. */
export function plainColumn(expr: string): string | null {
  const m = /^\(?\s*([A-Za-z_]\w*)\s*\)?$/.exec(expr.trim());
  return m ? m[1]! : null;
}

/** Orients a join so the referencing (many) side is on the left. */
export function orientJoin(a: { table: DatasetRef; column: string }[], b: { table: DatasetRef; column: string }[], bIsOne: boolean): ModelJoin | null {
  if (a.length === 0 || a.length !== b.length) return null;
  const [many, one] = bIsOne ? [a, b] : [b, a];
  return { left: many[0]!.table, right: one[0]!.table, on: many.map((m, i) => [m.column, one[i]!.column] as [string, string]) };
}

export async function filesUnder(dir: string, match: (name: string) => boolean, depth = 8): Promise<string[]> {
  if (depth < 0) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries.sort((x, y) => x.name.localeCompare(y.name))) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p, match, depth - 1)));
    else if (match(e.name)) out.push(p);
  }
  return out;
}

const sqlString = (v: string) => `'${v.replace(/'/g, "''")}'`;
export const sqlLiteral = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? v : sqlString(v));
