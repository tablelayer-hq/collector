import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import type { DatasetRef, ModelJoin, RawArtifact } from '../types.ts';
import { filesUnder, inlineAggregate, measureSql, orientJoin, plainColumn, selectSql, sqlLiteral, tableRef, type Agg, type Measure, type SemanticImport } from './common.ts';

// LookML project: views give tables, dimensions and measures; explores give
// joins. Measures become SQL on the view's table; joins become join hints.

export interface LookmlConfig {
  projectDir: string;
}

export type LkValue = string | LkNode | LkValue[];
export interface LkNode {
  name?: string;
  pairs: Array<[string, LkValue]>;
}

const RAW_KEYS = /^(sql\w*|html|expression\w*)$/;

/** Parses LookML into nested key/value nodes; repeated keys stay in order. */
export function parseLookml(text: string): LkNode {
  let i = 0;
  const n = text.length;
  const skip = () => {
    for (;;) {
      while (i < n && /\s/.test(text[i]!)) i++;
      if (text[i] === '#') {
        while (i < n && text[i] !== '\n') i++;
        continue;
      }
      return;
    }
  };
  const word = () => {
    const m = /^[^\s{}[\],:"#]+/.exec(text.slice(i, i + 512));
    if (!m) throw new Error(`unexpected '${text[i] ?? 'end of file'}' at offset ${i}`);
    i += m[0].length;
    return m[0];
  };
  const str = () => {
    i++; // opening quote
    let out = '';
    while (i < n && text[i] !== '"') {
      if (text[i] === '\\' && i + 1 < n) i++;
      out += text[i++];
    }
    i++;
    return out;
  };
  const raw = () => {
    const end = text.indexOf(';;', i);
    const v = text.slice(i, end < 0 ? n : end).trim();
    i = end < 0 ? n : end + 2;
    return v;
  };
  const list = (): LkValue[] => {
    i++; // [
    const items: LkValue[] = [];
    for (;;) {
      skip();
      if (i >= n || text[i] === ']') {
        i++;
        return items;
      }
      if (text[i] === ',') {
        i++;
        continue;
      }
      const head = text[i] === '"' ? str() : word();
      skip();
      if (text[i] === ':') {
        i++;
        skip();
        items.push({ pairs: [[head, text[i] === '"' ? str() : word()]] });
      } else items.push(head);
    }
  };
  const block = (name?: string): LkNode => {
    const node: LkNode = { ...(name !== undefined ? { name } : {}), pairs: [] };
    for (;;) {
      skip();
      if (i >= n) return node;
      if (text[i] === '}') {
        i++;
        return node;
      }
      const key = word();
      skip();
      if (text[i] !== ':') throw new Error(`expected ':' after '${key}' at offset ${i}`);
      i++;
      skip();
      let value: LkValue;
      if (RAW_KEYS.test(key)) value = raw();
      else if (text[i] === '{') {
        i++;
        value = block();
      } else if (text[i] === '[') value = list();
      else if (text[i] === '"') value = str();
      else {
        const w = word();
        skip();
        if (text[i] === '{') {
          i++;
          value = block(w);
        } else value = w;
      }
      node.pairs.push([key, value]);
    }
  };
  return block();
}

const isNode = (v: LkValue | undefined): v is LkNode => typeof v === 'object' && v !== null && !Array.isArray(v);
const all = (node: LkNode, key: string) => node.pairs.filter(([k]) => k === key).map(([, v]) => v);
const nodes = (node: LkNode, key: string) => all(node, key).filter(isNode);
const text = (node: LkNode, key: string): string | null => {
  const v = all(node, key)[0];
  return typeof v === 'string' ? v : null;
};

interface View {
  name: string;
  file: string;
  table: DatasetRef | null;
  dims: Map<string, string>;
  /** Dimension types, to read yesno filters. */
  dimTypes: Map<string, string>;
  measures: Map<string, LkNode>;
  primaryKey: string | null;
}

const AGG: Record<string, Agg> = { sum: 'sum', count: 'count', count_distinct: 'count_distinct', average: 'avg', min: 'min', max: 'max', median: 'median' };

/** Resolves `${TABLE}`, `${dimension}` and `${view.dimension}` to SQL on the view's own table; null when it reaches another view. */
function resolveDim(view: View, expr: string, depth = 0): string | null {
  if (depth > 8) return null;
  let failed = false;
  const out = expr.replace(/\$\{([\w.]+)\}(\.)?/g, (_, ref: string, dot: string | undefined) => {
    if (ref === 'TABLE') return dot ? '' : (view.table?.name ?? view.name);
    const [a, b] = ref.split('.');
    const name = b === undefined ? a! : a === view.name ? b : null;
    const sql = name ? view.dims.get(name) : undefined;
    if (sql === undefined) {
      failed = true;
      return '';
    }
    const r = resolveDim(view, sql, depth + 1);
    if (r === null) failed = true;
    return (r !== null && plainColumn(r) ? r : `(${r})`) + (dot ?? '');
  });
  return failed ? null : out.trim();
}

/** Looker filter expressions (the common forms) to SQL predicates. */
function filterSql(view: View, field: string, value: string): string | null {
  const dimName = field.includes('.') ? field.split('.')[1]! : field;
  const col = resolveDim(view, `\${${dimName}}`);
  if (col === null) return null;
  const v = value.trim();
  if (view.dimTypes.get(dimName) === 'yesno') return v.toLowerCase() === 'yes' ? col : v.toLowerCase() === 'no' ? `NOT ${col}` : null;
  if (/^-?NULL$/i.test(v)) return `${col} IS ${v.startsWith('-') ? 'NOT ' : ''}NULL`;
  const cmp = /^(>=|<=|>|<|!=)\s*(-?\d+(?:\.\d+)?)$/.exec(v);
  if (cmp) return `${col} ${cmp[1] === '!=' ? '<>' : cmp[1]} ${cmp[2]}`;
  const items = v.split(',').map((x) => x.trim()).filter((x) => x !== '');
  if (items.some((x) => x.includes('%'))) {
    if (items.length !== 1) return null;
    const neg = items[0]!.startsWith('-');
    return `${col} ${neg ? 'NOT ' : ''}LIKE ${sqlLiteral(items[0]!.replace(/^-/, ''))}`;
  }
  const pos = items.filter((x) => !x.startsWith('-'));
  const neg = items.filter((x) => x.startsWith('-')).map((x) => x.slice(1));
  const parts: string[] = [];
  if (pos.length === 1) parts.push(`${col} = ${sqlLiteral(pos[0]!)}`);
  if (pos.length > 1) parts.push(`${col} IN (${pos.map(sqlLiteral).join(', ')})`);
  if (neg.length === 1) parts.push(`${col} <> ${sqlLiteral(neg[0]!)}`);
  if (neg.length > 1) parts.push(`${col} NOT IN (${neg.map(sqlLiteral).join(', ')})`);
  return parts.length ? parts.join(' AND ') : null;
}

function filtersOf(view: View, m: LkNode): string[] | null {
  const out: string[] = [];
  for (const f of all(m, 'filters')) {
    // New syntax: filters: [field: "value", ...]; old: filters: { field: x value: "y" }
    const pairs: Array<[string, string]> = Array.isArray(f)
      ? f.filter(isNode).map((p) => [p.pairs[0]![0], String(p.pairs[0]![1])])
      : isNode(f) && text(f, 'field') ? [[text(f, 'field')!, text(f, 'value') ?? '']] : [];
    for (const [field, value] of pairs) {
      const sql = filterSql(view, field, value);
      if (sql === null) return null;
      out.push(sql);
    }
  }
  return out;
}

function aggregateOf(view: View, m: LkNode): Measure | null {
  const agg = AGG[text(m, 'type') ?? 'count'];
  if (!agg) return null;
  const sql = text(m, 'sql');
  const expr = sql === null ? null : resolveDim(view, sql);
  if (sql !== null && expr === null) return null;
  if (expr === null && agg !== 'count') return null;
  const filters = filtersOf(view, m);
  return filters === null ? null : { agg, expr, filters };
}

/** `type: number` measures: other measures of the same view combined with SQL. */
function numberSql(view: View, m: LkNode, depth = 0): string | null {
  const sql = text(m, 'sql');
  if (!sql || depth > 8) return null;
  let failed = false;
  const out = sql.replace(/\$\{([\w.]+)\}/g, (_, ref: string) => {
    const [a, b] = ref.split('.');
    const name = b === undefined ? a! : a === view.name ? b : null;
    const inner = name ? view.measures.get(name) : undefined;
    if (!inner) {
      failed = true;
      return '';
    }
    const s = text(inner, 'type') === 'number' ? numberSql(view, inner, depth + 1) : (() => {
      const a2 = aggregateOf(view, inner);
      return a2 ? inlineAggregate(a2) : null;
    })();
    if (s === null) failed = true;
    return `(${s})`;
  });
  return failed ? null : out.trim();
}

export async function readLookml(config: LookmlConfig): Promise<SemanticImport> {
  const files = await filesUnder(config.projectDir, (f) => f.endsWith('.lkml'));
  const views = new Map<string, View>();
  const explores: Array<{ file: string; node: LkNode }> = [];
  const warnings: string[] = [];
  for (const file of files) {
    const rel = relative(config.projectDir, file);
    let doc: LkNode;
    try {
      doc = parseLookml(await readFile(file, 'utf8'));
    } catch (err) {
      warnings.push(`LookML ${rel}: ${(err as Error).message}`);
      continue;
    }
    for (const v of nodes(doc, 'view')) {
      if (!v.name) continue;
      const derived = nodes(v, 'derived_table').length > 0;
      const tableText = text(v, 'sql_table_name');
      const view: View = {
        name: v.name,
        file: rel,
        table: derived ? null : tableText ? tableRef(tableText) : { namespace: [], name: v.name },
        dims: new Map(),
        dimTypes: new Map(),
        measures: new Map(),
        primaryKey: null,
      };
      for (const d of nodes(v, 'dimension')) {
        if (!d.name) continue;
        view.dims.set(d.name, text(d, 'sql') ?? `\${TABLE}.${d.name}`);
        view.dimTypes.set(d.name, text(d, 'type') ?? 'string');
        if (text(d, 'primary_key') === 'yes') view.primaryKey = d.name;
      }
      for (const g of nodes(v, 'dimension_group')) {
        if (!g.name) continue;
        const sql = text(g, 'sql') ?? `\${TABLE}.${g.name}`;
        const frames = all(g, 'timeframes')[0];
        for (const tf of Array.isArray(frames) ? frames.filter((x): x is string => typeof x === 'string') : ['raw', 'date', 'week', 'month', 'quarter', 'year']) view.dims.set(`${g.name}_${tf}`, sql);
      }
      for (const m of nodes(v, 'measure')) if (m.name) view.measures.set(m.name, m);
      views.set(view.name, view);
    }
    for (const e of nodes(doc, 'explore')) explores.push({ file: rel, node: e });
  }

  const artifacts: RawArtifact[] = [];
  let skipped = 0;
  for (const view of views.values()) {
    for (const [name, m] of view.measures) {
      if (text(m, 'hidden') === 'yes') continue; // helpers for other measures
      if (!view.table) {
        skipped++;
        continue;
      }
      let sql: string | null = null;
      if (text(m, 'type') === 'number') {
        const expr = numberSql(view, m);
        sql = expr === null ? null : selectSql(expr, view.table);
      } else {
        const agg = aggregateOf(view, m);
        sql = agg ? measureSql(agg, view.table) : null;
      }
      if (sql === null) {
        skipped++;
        continue;
      }
      artifacts.push({
        tool: 'lookml',
        path: `${view.file}#${view.name}.${name}`,
        name: text(m, 'label') ?? name,
        sql,
        refs: [view.table],
        description: text(m, 'description'),
      });
    }
  }
  if (skipped) warnings.push(`LookML: ${skipped} measure(s) use types, derived tables or references outside the translated subset; skipped`);

  // Explores: each join's sql_on (or foreign_key) as equality pairs between physical columns.
  for (const { file, node } of explores) {
    const exploreName = node.name ?? '';
    const baseView = views.get(text(node, 'from') ?? text(node, 'view_name') ?? exploreName);
    if (!baseView?.table) continue;
    const aliases = new Map<string, View>([[exploreName, baseView], [baseView.name, baseView]]);
    const joins: ModelJoin[] = [];
    for (const j of nodes(node, 'join')) {
      const view = views.get(text(j, 'from') ?? j.name ?? '');
      if (!view?.table || !j.name) continue;
      aliases.set(j.name, view);
      const sides: Array<[{ table: DatasetRef; column: string }, { table: DatasetRef; column: string }]> = [];
      const colOf = (alias: string, dim: string) => {
        const v = aliases.get(alias);
        const sql = v?.dims.get(dim) ?? (v ? `\${TABLE}.${dim}` : undefined);
        const col = v && sql !== undefined ? resolveDim(v, sql) : null;
        return v?.table && col && plainColumn(col) ? { table: v.table, column: plainColumn(col)!, alias } : null;
      };
      const fk = text(j, 'foreign_key');
      const on = text(j, 'sql_on');
      if (fk) {
        const [a, b] = fk.includes('.') ? fk.split('.') : [exploreName, fk];
        const left = colOf(a!, b!);
        const right = view.primaryKey ? colOf(j.name, view.primaryKey) : null;
        if (left && right) sides.push([left, right]);
      } else if (on) {
        for (const clause of on.split(/\s+AND\s+/i)) {
          const m = /^\s*\$\{(\w+)\.(\w+)\}\s*=\s*\$\{(\w+)\.(\w+)\}\s*$/.exec(clause.replace(/^\(|\)$/g, ''));
          if (!m) continue;
          const a = colOf(m[1]!, m[2]!);
          const b = colOf(m[3]!, m[4]!);
          if (!a || !b) continue;
          // Keep the joined view's column on the right.
          sides.push(a.alias === j.name ? [b, a] : [a, b]);
        }
      }
      if (sides.length === 0) continue;
      const rel = text(j, 'relationship') ?? 'many_to_one';
      const join = orientJoin(sides.map((s) => s[0]), sides.map((s) => s[1]), rel !== 'one_to_many');
      if (join) joins.push(join);
    }
    if (joins.length === 0) continue;
    artifacts.push({
      tool: 'lookml',
      path: `${file}#explore.${exploreName}`,
      name: text(node, 'label') ?? exploreName,
      sql: null,
      refs: [baseView.table, ...joins.flatMap((j) => [j.left, j.right])],
      description: text(node, 'description'),
      joins,
    });
  }
  return { artifacts, warnings };
}
