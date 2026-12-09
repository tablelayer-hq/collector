import { readFile } from 'node:fs/promises';
import { basename, relative } from 'node:path';
import { parse } from 'yaml';
import type { DatasetRef, ModelJoin, RawArtifact } from '../types.ts';
import { filesUnder, tableRef, type SemanticImport } from './common.ts';

// Databricks metric views: YAML with a source table, optional global filter,
// joins, dimensions and measures. Read live from Unity Catalog (the view
// definition) or from YAML files kept in a repository. Each measure becomes
// SQL on the source; joins become join hints.

export interface MetricViewsConfig {
  /** Folder of metric view YAML files (*.yml, *.yaml). */
  dir: string;
}

interface MvJoin {
  name: string;
  source: string;
  on?: string;
  using?: string[];
}
interface MvMeasure {
  name: string;
  expr: string;
  comment?: string;
  display_name?: string;
}
interface MetricView {
  version?: string | number;
  source: string;
  filter?: string;
  comment?: string;
  joins?: MvJoin[];
  dimensions?: Array<{ name: string; expr: string }>;
  measures?: MvMeasure[];
}

const unquote = (s: string) => s.replace(/^`|`$/g, '');

/** A table name relative to the view's own catalog and schema, as the payload resolver expects. */
function sourceRef(text: string, defaultNamespace: string[]): DatasetRef | null {
  const ref = tableRef(text.replace(/`/g, ''));
  if (!ref) return null;
  return ref.namespace.length ? ref : { namespace: defaultNamespace, name: ref.name };
}

/** Replaces MEASURE(`name`) with that measure's expression (other measures of the same view). */
function inlineMeasures(expr: string, measures: Map<string, MvMeasure>, depth = 0): string | null {
  if (depth > 8) return null;
  let failed = false;
  const out = expr.replace(/\bMEASURE\s*\(\s*(`[^`]+`|\w+)\s*\)/gi, (_, name: string) => {
    const m = measures.get(unquote(name));
    const inner = m ? inlineMeasures(m.expr, measures, depth + 1) : null;
    if (inner === null) failed = true;
    return `(${inner})`;
  });
  return failed ? null : out;
}

/**
 * `agg(x) FILTER (WHERE c)` as the whole measure becomes `agg(x) ... WHERE c`, the
 * shape the platform's SQL analysis reads; anything more complex stays as written.
 */
function splitFilter(expr: string): { select: string; where: string | null } {
  const m = /^\s*(\w+\s*\((?:[^()]|\([^()]*\))*\))\s*FILTER\s*\(\s*WHERE\s+([\s\S]+)\)\s*$/i.exec(expr);
  return m && !/FILTER\s*\(/i.test(m[2]!) ? { select: m[1]!, where: m[2]!.trim() } : { select: expr.trim(), where: null };
}

export function readMetricViewYaml(text: string, opts: { path: string; defaultNamespace?: string[] }): SemanticImport {
  const warnings: string[] = [];
  let mv: MetricView;
  try {
    mv = parse(text) as MetricView;
  } catch (err) {
    return { artifacts: [], warnings: [`metric view ${opts.path}: ${(err as Error).message}`] };
  }
  if (!mv || typeof mv.source !== 'string') return { artifacts: [], warnings: [`metric view ${opts.path}: no source`] };
  const ns = opts.defaultNamespace ?? [];
  const source = /^\s*select\b/i.test(mv.source) ? null : sourceRef(mv.source, ns);
  const joins = (mv.joins ?? []).map((j) => ({ ...j, ref: sourceRef(j.source, ns) }));
  const measures = new Map((mv.measures ?? []).map((m) => [m.name, m]));
  // `view.measure` after the `#`, like the other model imports, so measures of different views never share a slug.
  const view = opts.path.split(/[./]/).pop() ?? opts.path;
  const artifacts: RawArtifact[] = [];
  let skipped = 0;
  for (const m of measures.values()) {
    const expr = source ? inlineMeasures(m.expr, measures) : null;
    if (!source || expr === null) {
      skipped++;
      continue;
    }
    // Columns of joined tables are written `join_name.column`; those measures need the join in FROM.
    const used = joins.filter((j) => new RegExp(`\\b${j.name}\\.`).test(expr));
    if (used.some((j) => !j.ref)) {
      skipped++;
      continue;
    }
    const { select, where } = used.length ? { select: expr.trim(), where: null } : splitFilter(expr);
    const from = [source.namespace.slice(-1)[0], source.name].filter(Boolean).join('.');
    const joinSql = used
      .map((j) => {
        const t = [j.ref!.namespace.slice(-1)[0], j.ref!.name].filter(Boolean).join('.');
        const on = j.on ? j.on : (j.using ?? []).map((c) => `source.${c} = ${j.name}.${c}`).join(' AND ');
        return ` JOIN ${t} AS ${j.name} ON ${on}`;
      })
      .join('');
    const conds = [mv.filter, where].filter((c): c is string => !!c && c.trim() !== '');
    const sql = `SELECT ${select} FROM ${from}${used.length ? ' AS source' : ''}${joinSql}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''}`;
    artifacts.push({ tool: 'metric_view', path: `${opts.path}#${view}.${m.name}`, name: m.display_name ?? m.name, sql, refs: [source, ...used.map((j) => j.ref!)], description: m.comment ?? null });
  }
  if (skipped) warnings.push(`metric view ${opts.path}: ${skipped} measure(s) over a SQL source or unresolved references; skipped`);

  // Joins: `source.a = name.b` equalities, or `using` columns.
  const modelJoins: ModelJoin[] = [];
  for (const j of joins) {
    if (!source || !j.ref) continue;
    const pairs: Array<[string, string]> = j.using
      ? j.using.map((c) => [c, c])
      : (j.on ?? '').split(/\s+AND\s+/i).flatMap((clause) => {
          const m = new RegExp(`^\\s*(source|${j.name})\\.(\\w+)\\s*=\\s*(source|${j.name})\\.(\\w+)\\s*$`).exec(clause);
          if (!m || m[1] === m[3]) return [];
          return [m[1] === 'source' ? [m[2]!, m[4]!] : [m[4]!, m[2]!]] as Array<[string, string]>;
        });
    // A metric view joins its fact source to dimensions: the source is the many side.
    if (pairs.length) modelJoins.push({ left: source, right: j.ref, on: pairs });
  }
  if (modelJoins.length) artifacts.push({ tool: 'metric_view', path: `${opts.path}#joins`, name: basename(opts.path), sql: null, refs: [source!, ...modelJoins.map((j) => j.right)], description: mv.comment ?? null, joins: modelJoins });
  return { artifacts, warnings };
}

export async function readMetricViews(config: MetricViewsConfig): Promise<SemanticImport> {
  const files = await filesUnder(config.dir, (f) => /\.ya?ml$/.test(f));
  const out: SemanticImport = { artifacts: [], warnings: [] };
  for (const file of files) {
    const r = readMetricViewYaml(await readFile(file, 'utf8'), { path: relative(config.dir, file).replace(/\.ya?ml$/, '') });
    out.artifacts.push(...r.artifacts);
    out.warnings.push(...r.warnings);
  }
  return out;
}
