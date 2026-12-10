import { readFile, stat } from 'node:fs/promises';
import { basename, relative } from 'node:path';
import type { DatasetRef, ModelJoin, RawArtifact } from '../types.ts';
import { filesUnder, selectSql, sqlLiteral, type SemanticImport } from './common.ts';

// Power BI semantic model, as TMSL (`model.bim`) or TMDL (a `definition/`
// folder, as in .pbip projects). Tables map to warehouse tables through their
// Power Query partition; measures written in the common DAX subset become SQL;
// relationships become join hints.

export interface PowerBiConfig {
  /** A model.bim file, a TMDL definition folder, or a .pbip project folder. */
  modelPath: string;
}

interface PbiColumn {
  name: string;
  source: string;
  /** A DAX calculated column: it has no warehouse column to read. */
  calculated?: boolean;
}
interface PbiTable {
  name: string;
  file: string;
  physical: DatasetRef | null;
  columns: PbiColumn[];
  measures: Array<{ name: string; expression: string; description: string | null }>;
}
interface PbiRelationship {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  /** both: many-to-many or one-to-one; otherwise from is the many side. */
  fromMany: boolean;
}

/** The warehouse table a Power Query (M) partition reads, for SQL sources' navigation steps. */
export function physicalTableOf(m: string): DatasetRef | null {
  const sql = /\{\s*\[\s*Schema\s*=\s*"([^"]+)"\s*,\s*Item\s*=\s*"([^"]+)"\s*\]\s*\}/i.exec(m);
  if (sql) return { namespace: [sql[1]!], name: sql[2]! };
  // Snowflake, BigQuery and Databricks navigate by Name: the last two are schema and table.
  const names = [...m.matchAll(/\{\s*\[\s*Name\s*=\s*"([^"]+)"(?:\s*,\s*Kind\s*=\s*"(\w+)")?\s*\]\s*\}/gi)];
  const table = names.findLast((n) => !n[2] || /^(table|view)$/i.test(n[2]));
  if (!table) return null;
  const schema = names[names.indexOf(table) - 1];
  return { namespace: schema ? [schema[1]!] : [], name: table[1]! };
}

// ---- TMSL ----

const joinLines = (v: unknown) => (Array.isArray(v) ? v.join('\n') : typeof v === 'string' ? v : '');

function fromTmsl(json: string, file: string): { tables: PbiTable[]; relationships: PbiRelationship[] } {
  const doc = JSON.parse(json) as { model?: Record<string, unknown> };
  const model = (doc.model ?? doc) as { tables?: Array<Record<string, unknown>>; relationships?: Array<Record<string, unknown>> };
  const tables: PbiTable[] = (model.tables ?? []).map((t) => {
    const partitions = (t['partitions'] as Array<{ source?: { expression?: unknown } }> | undefined) ?? [];
    return {
      name: String(t['name']),
      file,
      physical: partitions.map((p) => physicalTableOf(joinLines(p.source?.expression))).find(Boolean) ?? null,
      columns: ((t['columns'] as Array<Record<string, unknown>> | undefined) ?? []).map((c) => ({ name: String(c['name']), source: String(c['sourceColumn'] ?? c['name']), calculated: c['type'] === 'calculated' || c['expression'] !== undefined })),
      measures: ((t['measures'] as Array<Record<string, unknown>> | undefined) ?? []).map((m) => ({ name: String(m['name']), expression: joinLines(m['expression']), description: typeof m['description'] === 'string' ? m['description'] : null })),
    };
  });
  const relationships = (model.relationships ?? []).filter((r) => r['isActive'] !== false).map((r) => ({
    fromTable: String(r['fromTable']),
    fromColumn: String(r['fromColumn']),
    toTable: String(r['toTable']),
    toColumn: String(r['toColumn']),
    fromMany: (r['fromCardinality'] ?? 'many') === 'many' && (r['toCardinality'] ?? 'one') === 'one',
  }));
  return { tables, relationships };
}

// ---- TMDL ----

interface TmdlNode {
  kind: string;
  name: string;
  value: string | null;
  props: Record<string, string>;
  children: TmdlNode[];
  description: string | null;
}

const OBJECTS = new Set(['table', 'column', 'measure', 'partition', 'relationship', 'hierarchy', 'level', 'calculationGroup', 'calculationItem', 'annotation', 'model', 'database', 'role', 'expression', 'perspective', 'culture', 'dataSource', 'ref', 'queryGroup', 'tablePermission', 'extendedProperty', 'linguisticMetadata', 'variation', 'calculatedTable']);

const indentOf = (line: string) => {
  const m = /^[\t ]*/.exec(line)![0];
  return m.replace(/ {4}/g, '\t').replace(/ /g, '').length;
};

function readName(s: string): [string, string] {
  if (s.startsWith("'")) {
    let i = 1;
    let out = '';
    while (i < s.length) {
      if (s[i] === "'" && s[i + 1] === "'") {
        out += "'";
        i += 2;
      } else if (s[i] === "'") break;
      else out += s[i++];
    }
    return [out, s.slice(i + 1)];
  }
  const m = /^[^\s=:.]+/.exec(s);
  return [m?.[0] ?? '', s.slice(m?.[0].length ?? 0)];
}

/** Parses TMDL into object nodes with their properties and multi-line expressions. */
export function parseTmdl(text: string): TmdlNode[] {
  const lines = text.replace(/\r/g, '').split('\n');
  const roots: TmdlNode[] = [];
  const stack: Array<{ node: TmdlNode; indent: number }> = [];
  let doc: string[] = [];
  let i = 0;
  // A multi-line value: deeper lines, or a ``` fence, after `x =`. The fence
  // opens either on its own line or at the end of the `x =` line (`opened`).
  const block = (minIndent: number, opened = false): string => {
    const out: string[] = [];
    if (opened || lines[i]?.trim() === '```') {
      if (!opened) i++;
      while (i < lines.length && lines[i]!.trim() !== '```') out.push(lines[i++]!);
      i++;
      return out.join('\n').trim();
    }
    while (i < lines.length && (lines[i]!.trim() === '' || indentOf(lines[i]!) >= minIndent)) out.push(lines[i++]!);
    return out.join('\n').trim();
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const t = line.trim();
    const indent = indentOf(line);
    i++;
    if (t === '') continue;
    if (t.startsWith('///')) {
      doc.push(t.slice(3).trim());
      continue;
    }
    if (t.startsWith('//')) continue;
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack[stack.length - 1]?.node;
    const kw = /^(\w+)\s+(.*)$/.exec(t);
    if (kw && OBJECTS.has(kw[1]!)) {
      const [name, rest] = readName(kw[2]!.trim());
      const eq = /^\s*=\s*(.*)$/.exec(rest);
      let value = eq ? eq[1]!.trim() : null;
      if (eq && (value === '' || value === '```')) value = block(indent + 2, value === '```');
      const node: TmdlNode = { kind: kw[1]!, name, value, props: {}, children: [], description: doc.length ? doc.join(' ') : null };
      doc = [];
      (parent ? parent.children : roots).push(node);
      stack.push({ node, indent });
      continue;
    }
    doc = [];
    const prop = /^(\w+)\s*([:=])\s*(.*)$/.exec(t);
    if (prop && parent) {
      let v = prop[3]!.trim();
      if (prop[2] === '=' && (v === '' || v === '```')) v = block(indent + 1, v === '```');
      parent.props[prop[1]!] = v;
    }
  }
  return roots;
}

function fromTmdl(files: Array<{ file: string; text: string }>): { tables: PbiTable[]; relationships: PbiRelationship[] } {
  const tables: PbiTable[] = [];
  const relationships: PbiRelationship[] = [];
  const colRef = (v: string) => {
    const [table, rest] = readName(v.trim());
    return [table, readName(rest.replace(/^\./, ''))[0]] as const;
  };
  for (const { file, text } of files) {
    for (const node of parseTmdl(text)) {
      const all = node.kind === 'model' ? node.children : [node];
      for (const n of all) {
        if (n.kind === 'table') {
          tables.push({
            name: n.name,
            file,
            physical: n.children.filter((c) => c.kind === 'partition').map((p) => physicalTableOf(p.props['source'] ?? p.value ?? '')).find(Boolean) ?? null,
            columns: n.children.filter((c) => c.kind === 'column').map((c) => ({ name: c.name, source: c.props['sourceColumn'] ?? c.name, calculated: c.value !== null })),
            measures: n.children.filter((c) => c.kind === 'measure').map((m) => ({ name: m.name, expression: m.value ?? '', description: m.description })),
          });
        }
        if (n.kind === 'relationship' && n.props['isActive'] !== 'false' && n.props['fromColumn'] && n.props['toColumn']) {
          const [fromTable, fromColumn] = colRef(n.props['fromColumn']);
          const [toTable, toColumn] = colRef(n.props['toColumn']);
          relationships.push({ fromTable, fromColumn, toTable, toColumn, fromMany: (n.props['fromCardinality'] ?? 'many') === 'many' && (n.props['toCardinality'] ?? 'one') === 'one' });
        }
      }
    }
  }
  return { tables, relationships };
}

// ---- DAX subset ----

type Tok = { t: 'num' | 'str' | 'col' | 'measure' | 'ident' | 'op' | 'punct'; v: string; table?: string };

function lexDax(src: string): Tok[] | null {
  const out: Tok[] = [];
  let i = 0;
  const readCol = (): string | null => {
    const end = src.indexOf(']', i);
    if (end < 0) return null;
    const v = src.slice(i + 1, end);
    i = end + 1;
    return v;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (src.startsWith('//', i) || src.startsWith('--', i)) {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (/\d/.test(c)) {
      const m = /^\d+(\.\d+)?/.exec(src.slice(i))![0];
      out.push({ t: 'num', v: m });
      i += m.length;
    } else if (c === '"') {
      let v = '';
      i++;
      while (i < src.length) {
        if (src[i] === '"' && src[i + 1] === '"') {
          v += '"';
          i += 2;
        } else if (src[i] === '"') break;
        else v += src[i++];
      }
      i++;
      out.push({ t: 'str', v });
    } else if (c === "'" || /[A-Za-z_]/.test(c)) {
      let name: string;
      if (c === "'") {
        const [n, rest] = readName(src.slice(i));
        name = n;
        i = src.length - rest.length;
      } else {
        name = /^[A-Za-z_][\w.]*/.exec(src.slice(i))![0];
        i += name.length;
      }
      if (src[i] === '[') {
        const col = readCol();
        if (col === null) return null;
        out.push({ t: 'col', v: col, table: name });
      } else out.push({ t: 'ident', v: name });
    } else if (c === '[') {
      const m = readCol();
      if (m === null) return null;
      out.push({ t: 'measure', v: m });
    } else {
      const op = ['&&', '||', '<>', '>=', '<=', '==', '=', '<', '>', '+', '-', '*', '/'].find((o) => src.startsWith(o, i));
      if (op) {
        out.push({ t: 'op', v: op });
        i += op.length;
      } else if ('(),{}'.includes(c)) {
        out.push({ t: 'punct', v: c });
        i++;
      } else return null;
    }
  }
  return out;
}

class Unsupported extends Error {}

interface DaxCtx {
  table: PbiTable;
  tables: Map<string, PbiTable>;
  depth: number;
}

const AGG_FN: Record<string, string> = { SUM: 'sum', AVERAGE: 'avg', MIN: 'min', MAX: 'max', COUNT: 'count', COUNTA: 'count', DISTINCTCOUNT: 'count', MEDIAN: 'median' };

/**
 * Translates a DAX measure over one table to SQL. Supported: SUM, AVERAGE,
 * MIN, MAX, COUNT(A), DISTINCTCOUNT, MEDIAN, COUNTROWS, SUMX/AVERAGEX over
 * row arithmetic, CALCULATE with column filters, DIVIDE, arithmetic and
 * references to other measures of the same table. Anything else: null.
 */
export function daxToSql(expression: string, ctx: DaxCtx): { select: string; where: string[] } | null {
  const toks = lexDax(expression.replace(/^\s*=\s*/, ''));
  if (!toks || toks.length === 0) return null;
  let p = 0;
  const peek = () => toks[p];
  const take = (v?: string) => {
    const t = toks[p];
    if (!t || (v !== undefined && t.v.toUpperCase() !== v)) throw new Unsupported(`expected ${v ?? 'a token'}`);
    p++;
    return t;
  };
  // `[Amount]` with no table names a column of the measure's own table when no
  // measure has that name, as DAX allows inside a table's measures.
  const isBareColumn = (t: Tok | undefined) => t?.t === 'measure' && !ctx.table.measures.some((m) => m.name === t.v) && ctx.table.columns.some((c) => c.name === t.v);
  const column = (t: Tok, rowContext = false): string => {
    const table = isBareColumn(t) ? ctx.table : ctx.tables.get(t.table ?? '');
    if (!table || table !== ctx.table) throw new Unsupported(`column of another table: ${t.table}`);
    const col = table.columns.find((c) => c.name === t.v);
    if (!col && rowContext) throw new Unsupported('unknown column');
    if (col?.calculated) throw new Unsupported(`calculated column ${t.v}`);
    return col?.source ?? t.v;
  };
  // Row-level arithmetic (SUMX bodies, filter values).
  const rowExpr = (): string => {
    let left = rowTerm();
    while (peek()?.t === 'op' && ['+', '-', '*', '/'].includes(peek()!.v)) left = `${left} ${take().v} ${rowTerm()}`;
    return left;
  };
  const rowTerm = (): string => {
    const t = take();
    if (t.t === 'num') return t.v;
    if (t.t === 'str') return sqlLiteral(t.v);
    if (t.t === 'col' || isBareColumn(t)) return column(t, true);
    if (t.v === '(') {
      const e = rowExpr();
      take(')');
      return `(${e})`;
    }
    throw new Unsupported(`row expression ${t.v}`);
  };
  const filter = (): string => {
    if (peek()?.t === 'ident' && peek()!.v.toUpperCase() === 'NOT') {
      take();
      return `NOT (${filter()})`;
    }
    if (peek()?.v === '(') {
      take('(');
      const f = filterOr();
      take(')');
      return `(${f})`;
    }
    const c = take();
    if (c.t !== 'col' && !isBareColumn(c)) throw new Unsupported('filter must start with a column');
    const col = column(c, true);
    const op = take();
    if (op.t === 'ident' && op.v.toUpperCase() === 'IN') {
      take('{');
      const items: string[] = [];
      while (peek()?.v !== '}') {
        const v = take();
        if (v.t !== 'str' && v.t !== 'num') throw new Unsupported('IN list');
        items.push(v.t === 'str' ? sqlLiteral(v.v) : v.v);
        if (peek()?.v === ',') take();
      }
      take('}');
      return `${col} IN (${items.join(', ')})`;
    }
    if (op.t !== 'op' || !['=', '==', '<>', '<', '>', '<=', '>='].includes(op.v)) throw new Unsupported('filter operator');
    const right = rowTerm();
    return `${col} ${op.v === '==' ? '=' : op.v} ${right}`;
  };
  const filterOr = (): string => {
    let f = filterAnd();
    while (peek()?.v === '||') {
      take();
      f = `${f} OR ${filterAnd()}`;
    }
    return f;
  };
  const filterAnd = (): string => {
    let f = filter();
    while (peek()?.v === '&&') {
      take();
      f = `${f} AND ${filter()}`;
    }
    return f;
  };
  // Aggregate-level expressions. `where` collects CALCULATE filters at the top.
  const expr = (where: string[] | null): string => {
    let left = term(where);
    while (peek()?.t === 'op' && ['+', '-'].includes(peek()!.v)) left = `${left} ${take().v} ${term(null)}`;
    return left;
  };
  const term = (where: string[] | null): string => {
    let left = factor(where);
    while (peek()?.t === 'op' && ['*', '/'].includes(peek()!.v)) left = `${left} ${take().v} ${factor(null)}`;
    return left;
  };
  const factor = (where: string[] | null): string => {
    const t = take();
    if (t.t === 'num') return t.v;
    if (t.v === '(') {
      const e = expr(null);
      take(')');
      return `(${e})`;
    }
    if (t.t === 'measure') {
      const m = ctx.table.measures.find((x) => x.name === t.v);
      if (!m || ctx.depth > 8) throw new Unsupported(`measure ${t.v}`);
      const inner = daxToSql(m.expression, { ...ctx, depth: ctx.depth + 1 });
      if (!inner) throw new Unsupported(`measure ${t.v}`);
      return inner.where.length ? inlineFilter(inner.select, inner.where) : `(${inner.select})`;
    }
    if (t.t !== 'ident') throw new Unsupported(`unexpected ${t.v}`);
    const fn = t.v.toUpperCase();
    take('(');
    let out: string;
    if (AGG_FN[fn]) {
      const c = take();
      if (c.t !== 'col' && !isBareColumn(c)) throw new Unsupported(`${fn} needs a column`);
      const col = column(c, true);
      out = fn === 'DISTINCTCOUNT' ? `count(DISTINCT ${col})` : fn === 'MEDIAN' ? `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${col})` : `${AGG_FN[fn]}(${col})`;
    } else if (fn === 'COUNTROWS') {
      const tbl = take();
      if (ctx.tables.get(tbl.v) !== ctx.table) throw new Unsupported('COUNTROWS of another table');
      out = 'count(*)';
    } else if (fn === 'SUMX' || fn === 'AVERAGEX' || fn === 'MINX' || fn === 'MAXX') {
      const tbl = take();
      if (ctx.tables.get(tbl.v) !== ctx.table) throw new Unsupported(`${fn} over another table`);
      take(',');
      out = `${{ SUMX: 'sum', AVERAGEX: 'avg', MINX: 'min', MAXX: 'max' }[fn]}(${rowExpr()})`;
    } else if (fn === 'DIVIDE') {
      const a = expr(null);
      take(',');
      const b = expr(null);
      let alt: string | null = null;
      if (peek()?.v === ',') {
        take();
        alt = expr(null);
      }
      out = alt === null ? `${a} / NULLIF(${b}, 0)` : `COALESCE(${a} / NULLIF(${b}, 0), ${alt})`;
    } else if (fn === 'CALCULATE') {
      const filters: string[] = [];
      const inner = expr(null);
      while (peek()?.v === ',') {
        take();
        filters.push(filterOr());
      }
      if (where && filters.length) {
        where.push(...filters);
        out = inner;
      } else out = filters.length ? inlineFilter(inner, filters) : inner;
    } else throw new Unsupported(`function ${fn}`);
    take(')');
    return out;
  };
  try {
    const where: string[] = [];
    const select = expr(where);
    if (p !== toks.length) return null;
    return { select, where };
  } catch (err) {
    if (err instanceof Unsupported) return null;
    throw err;
  }
}

/** Folds filters into each aggregate of an expression: `sum(x)` → `sum(CASE WHEN f THEN x END)`. */
function inlineFilter(select: string, filters: string[]): string {
  const cond = filters.join(' AND ');
  return `(${select
    .replace(/count\(\*\)/g, `count(CASE WHEN ${cond} THEN 1 END)`)
    .replace(/\b(sum|avg|min|max|count)\((DISTINCT )?(?!CASE)([^()]+)\)/g, (_, fn: string, d: string | undefined, e: string) => `${fn}(${d ?? ''}CASE WHEN ${cond} THEN ${e} END)`)})`;
}

export async function readPowerBi(config: PowerBiConfig): Promise<SemanticImport> {
  const warnings: string[] = [];
  const info = await stat(config.modelPath);
  let model: { tables: PbiTable[]; relationships: PbiRelationship[] };
  if (info.isFile()) {
    model = fromTmsl(await readFile(config.modelPath, 'utf8'), basename(config.modelPath));
  } else {
    const bim = (await filesUnder(config.modelPath, (f) => f === 'model.bim'))[0];
    if (bim) model = fromTmsl(await readFile(bim, 'utf8'), relative(config.modelPath, bim));
    else {
      const files = await filesUnder(config.modelPath, (f) => f.endsWith('.tmdl'));
      model = fromTmdl(await Promise.all(files.map(async (f) => ({ file: relative(config.modelPath, f), text: await readFile(f, 'utf8') }))));
    }
  }
  const tables = new Map(model.tables.map((t) => [t.name, t]));
  const artifacts: RawArtifact[] = [];
  let skipped = 0;
  for (const table of model.tables) {
    for (const m of table.measures) {
      const sql = table.physical ? daxToSql(m.expression, { table, tables, depth: 0 }) : null;
      if (!sql || !table.physical) {
        skipped++;
        continue;
      }
      artifacts.push({ tool: 'powerbi', path: `${table.file}#${table.name}.${m.name}`, name: m.name, sql: selectSql(sql.select, table.physical, sql.where), refs: [table.physical], description: m.description });
    }
  }
  if (skipped) warnings.push(`Power BI: ${skipped} measure(s) use DAX outside the translated subset or tables without a SQL source; skipped`);

  const joins: ModelJoin[] = [];
  for (const r of model.relationships) {
    const from = tables.get(r.fromTable);
    const to = tables.get(r.toTable);
    if (!from?.physical || !to?.physical || !r.fromMany) continue;
    const src = (t: PbiTable, c: string) => t.columns.find((x) => x.name === c)?.source ?? c;
    joins.push({ left: from.physical, right: to.physical, on: [[src(from, r.fromColumn), src(to, r.toColumn)]] });
  }
  if (joins.length) {
    artifacts.push({ tool: 'powerbi', path: 'relationships', name: 'Model relationships', sql: null, refs: joins.flatMap((j) => [j.left, j.right]), description: null, joins });
  }
  return { artifacts, warnings };
}
