import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { parse } from 'yaml';
import type { DatasetRef, ModelJoin, RawArtifact } from '../types.ts';
import { filesUnder, inlineAggregate, measureSql, orientJoin, plainColumn, selectSql, tableRef, type Agg, type Measure, type SemanticImport } from './common.ts';

// Cube data model: cubes give tables, dimensions and measures; joins give join
// hints. YAML files are parsed; JS files are evaluated in an empty context
// where every free name renders as a `{name}` template, the YAML form.

export interface CubeConfig {
  modelDir: string;
}

interface Member {
  name: string;
  sql?: string;
  type?: string;
  title?: string;
  description?: string;
  primaryKey?: boolean;
  relationship?: string;
  hidden?: boolean;
  filters?: Array<{ sql: string }>;
}

interface CubeDef {
  name: string;
  file: string;
  table: DatasetRef | null;
  title?: string;
  description?: string;
  dims: Map<string, Member>;
  measures: Map<string, Member>;
  joins: Array<{ name: string; relationship: string; sql: string }>;
}

const AGG: Record<string, Agg> = { count: 'count', count_distinct: 'count_distinct', count_distinct_approx: 'count_distinct', countDistinct: 'count_distinct', countDistinctApprox: 'count_distinct', sum: 'sum', avg: 'avg', min: 'min', max: 'max' };

// Runs inside the sandbox, so no host object or function is reachable from model code.
const PRELUDE = `
var __cubes = [];
function cube(name, def) { __cubes.push(Object.assign({}, def, { name: name })); }
function view() {}
function __ref(path) {
  var render = function () { return '{' + path + '}'; };
  return new Proxy(function () {}, {
    get: function (t, p) { return p === Symbol.toPrimitive || p === 'toString' || p === 'valueOf' ? render : typeof p === 'string' ? __ref(path + '.' + p) : undefined; },
    apply: render,
  });
}
var __scope = new Proxy({}, {
  has: function (t, p) { return typeof p === 'string' && !(p in globalThis); },
  get: function (t, p) { return typeof p === 'string' ? __ref(p) : undefined; },
});
`;

/** Evaluates a Cube JS model file; `cube()` calls are recorded and every free name renders as `{name}`. */
function evalCubeJs(code: string): Array<Record<string, unknown>> {
  const ctx = createContext({});
  runInContext(PRELUDE, ctx);
  const body = code.replace(/^\s*(import|export)\b.*$/gm, '').replace(/\brequire\s*\(/g, '(function () { return {}; })(');
  runInContext(`with (__scope) { ${body}\n}`, ctx, { timeout: 1000 });
  const json = runInContext(`JSON.stringify(__cubes, function (k, v) { return typeof v === 'function' ? String(v()) : v; })`, ctx, { timeout: 1000 }) as string;
  return JSON.parse(json) as Array<Record<string, unknown>>;
}

const str = (v: unknown): string | undefined => {
  if (typeof v === 'function') v = (v as () => unknown)();
  return v === undefined || v === null ? undefined : String(v);
};

/** Members from either YAML (a list with `name`) or JS (a map keyed by name). */
function membersOf(v: unknown): Member[] {
  const list: Array<Record<string, unknown>> = Array.isArray(v) ? (v as Array<Record<string, unknown>>) : v && typeof v === 'object' ? Object.entries(v as Record<string, Record<string, unknown>>).map(([name, m]) => ({ ...m, name })) : [];
  return list.map((m) => {
    const sql = str(m['sql']);
    const type = str(m['type']);
    const title = str(m['title']);
    const description = str(m['description']);
    const relationship = str(m['relationship']);
    const filters = Array.isArray(m['filters']) ? (m['filters'] as Array<Record<string, unknown>>).map((f) => ({ sql: str(f['sql']) ?? '' })) : undefined;
    return {
      name: String(m['name']),
      ...(sql !== undefined ? { sql } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(relationship !== undefined ? { relationship } : {}),
      ...(m['public'] === false || m['shown'] === false ? { hidden: true } : {}),
      ...(m['primary_key'] === true || m['primaryKey'] === true ? { primaryKey: true } : {}),
      ...(filters ? { filters } : {}),
    };
  });
}

function cubeOf(raw: Record<string, unknown>, file: string): CubeDef {
  const sqlTable = str(raw['sql_table'] ?? raw['sqlTable']);
  const sql = str(raw['sql']);
  // `SELECT * FROM schema.table` is a table in all but name.
  const plain = sql ? /^\s*select\s+\*\s+from\s+([\w."`]+)\s*;?\s*$/i.exec(sql)?.[1] : undefined;
  const title = str(raw['title']);
  const description = str(raw['description']);
  return {
    name: String(raw['name']),
    file,
    table: sqlTable ? tableRef(sqlTable) : plain ? tableRef(plain) : null,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    dims: new Map(membersOf(raw['dimensions']).map((m) => [m.name, m])),
    measures: new Map(membersOf(raw['measures']).map((m) => [m.name, m])),
    joins: membersOf(raw['joins']).map((j) => ({ name: j.name, relationship: j.relationship ?? 'many_to_one', sql: j.sql ?? '' })),
  };
}

const TEMPLATE = /\$?\{([\w.]+)\}(\.)?/g;

/** Resolves `{CUBE}.col`, `{CUBE.member}`, `{member}` and `{cube.member}` on the cube's own table; null otherwise. */
function resolve(cube: CubeDef, expr: string, depth = 0): string | null {
  if (depth > 8) return null;
  let failed = false;
  const out = expr.replace(TEMPLATE, (_, ref: string, dot: string | undefined) => {
    if (ref === 'CUBE' || ref === cube.name) return dot ? '' : (cube.table?.name ?? cube.name);
    const [a, b] = ref.split('.');
    const name = b === undefined ? a! : a === 'CUBE' || a === cube.name ? b : null;
    const member = name ? (cube.dims.get(name) ?? cube.measures.get(name)) : undefined;
    if (!member) {
      failed = true;
      return '';
    }
    if (cube.measures.has(member.name)) {
      const m = measureSqlOf(cube, member, depth + 1);
      if (m === null) failed = true;
      return `(${m})${dot ?? ''}`;
    }
    const r = resolve(cube, member.sql ?? member.name, depth + 1);
    if (r === null) failed = true;
    return (r !== null && plainColumn(r) ? r : `(${r})`) + (dot ?? '');
  });
  return failed ? null : out.trim();
}

function aggregateOf(cube: CubeDef, m: Member, depth: number): Measure | null {
  const agg = AGG[m.type ?? 'count'];
  if (!agg) return null;
  const expr = m.sql === undefined ? null : resolve(cube, m.sql, depth);
  if (m.sql !== undefined && expr === null) return null;
  if (expr === null && agg !== 'count') return null;
  const filters: string[] = [];
  for (const f of m.filters ?? []) {
    const r = resolve(cube, f.sql, depth);
    if (r === null) return null;
    filters.push(r);
  }
  return { agg, expr, filters };
}

/** A measure as an inline aggregate expression (for `number` measures that combine others). */
function measureSqlOf(cube: CubeDef, m: Member, depth = 0): string | null {
  if (m.type === 'number') return m.sql === undefined ? null : resolve(cube, m.sql, depth);
  const a = aggregateOf(cube, m, depth);
  return a ? inlineAggregate(a) : null;
}

export async function readCube(config: CubeConfig): Promise<SemanticImport> {
  const files = await filesUnder(config.modelDir, (f) => /\.(ya?ml|js)$/.test(f));
  const cubes = new Map<string, CubeDef>();
  const warnings: string[] = [];
  for (const file of files) {
    const rel = relative(config.modelDir, file);
    const source = await readFile(file, 'utf8');
    try {
      const raws = file.endsWith('.js') ? evalCubeJs(source) : (((parse(source) as { cubes?: Array<Record<string, unknown>> } | null)?.cubes) ?? []);
      for (const raw of raws) if (raw['name']) cubes.set(String(raw['name']), cubeOf(raw, rel));
    } catch (err) {
      warnings.push(`Cube ${rel}: ${(err as Error).message}`);
    }
  }

  const artifacts: RawArtifact[] = [];
  let skipped = 0;
  for (const cube of cubes.values()) {
    for (const m of cube.measures.values()) {
      if (m.hidden) continue;
      let sql: string | null = null;
      if (cube.table) {
        if (m.type === 'number') {
          const expr = measureSqlOf(cube, m);
          sql = expr === null ? null : selectSql(expr, cube.table);
        } else {
          const agg = aggregateOf(cube, m, 0);
          sql = agg ? measureSql(agg, cube.table) : null;
        }
      }
      if (sql === null) {
        skipped++;
        continue;
      }
      artifacts.push({ tool: 'cube', path: `${cube.file}#${cube.name}.${m.name}`, name: m.title ?? m.name, sql, refs: [cube.table!], description: m.description ?? null });
    }
  }
  if (skipped) warnings.push(`Cube: ${skipped} measure(s) use SQL-defined cubes, types or references outside the translated subset; skipped`);

  // Joins: `{CUBE}.a = {other}.b` (or `{CUBE.a} = {other.b}`) pairs between physical columns.
  for (const cube of cubes.values()) {
    if (!cube.table) continue;
    const joins: ModelJoin[] = [];
    for (const j of cube.joins) {
      const other = cubes.get(j.name);
      if (!other?.table) continue;
      const mine: Array<{ table: DatasetRef; column: string }> = [];
      const theirs: Array<{ table: DatasetRef; column: string }> = [];
      for (const clause of j.sql.split(/\s+AND\s+/i)) {
        const sides = clause.split('=').map((s) => s.trim().replace(/^\(|\)$/g, ''));
        if (sides.length !== 2) continue;
        const cols = sides.map((side) => {
          const owner = /^\$?\{(\w+)[.}]/.exec(side)?.[1];
          const c = owner === 'CUBE' || owner === cube.name ? cube : owner === other.name ? other : null;
          const col = c ? resolve(c, side.replace(new RegExp(`\\{${owner}([.}])`), '{CUBE$1')) : null;
          return c && col && plainColumn(col) ? { cube: c, column: plainColumn(col)! } : null;
        });
        const [a, b] = cols;
        if (!a || !b || a.cube === b.cube) continue;
        const [m, t] = a.cube === cube ? [a, b] : [b, a];
        mine.push({ table: cube.table, column: m.column });
        theirs.push({ table: other.table, column: t.column });
      }
      const otherIsOne = !/^(one_to_many|hasMany|has_many)$/.test(j.relationship);
      const join = orientJoin(mine, theirs, otherIsOne);
      if (join) joins.push(join);
    }
    if (joins.length === 0) continue;
    artifacts.push({ tool: 'cube', path: `${cube.file}#${cube.name}.joins`, name: cube.title ?? cube.name, sql: null, refs: [cube.table, ...joins.flatMap((j) => [j.left, j.right])], description: cube.description ?? null, joins });
  }
  return { artifacts, warnings };
}
