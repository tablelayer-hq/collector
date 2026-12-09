import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { DatasetRef, RawArtifact, RawLineage } from './types.ts';

// dbt artifacts enrich a warehouse source: lineage between models and sources,
// metric definitions and saved queries become artifacts (structure and SQL the
// customer wrote, never row data).

export interface DbtConfig {
  /** Optional: saved queries can be read without a dbt project. */
  manifestPath?: string | undefined;
  savedQueriesDir?: string | undefined;
}

interface DbtRelationNode {
  resource_type: string;
  name: string;
  database?: string;
  schema?: string;
  alias?: string;
  identifier?: string;
  description?: string;
  original_file_path?: string;
  depends_on?: { nodes?: string[] };
}

interface DbtManifest {
  nodes?: Record<string, DbtRelationNode>;
  sources?: Record<string, DbtRelationNode>;
  semantic_models?: Record<string, { name: string; node_relation?: { database?: string; schema_name: string; alias: string }; measures?: Array<{ name: string; agg: string; expr?: string }> }>;
  metrics?: Record<string, {
    name: string;
    label?: string;
    description?: string;
    type: string;
    type_params?: { measure?: { name: string } };
    filter?: { where_filters?: Array<{ where_sql_template: string }> } | null;
    original_file_path?: string;
  }>;
}

const relationOf = (n: DbtRelationNode): DatasetRef | null =>
  n.schema ? { namespace: [n.database ?? '', n.schema].filter((s) => s !== ''), name: n.alias ?? n.identifier ?? n.name } : null;

export interface DbtEnrichment {
  lineage: RawLineage[];
  artifacts: RawArtifact[];
  /** Model and column descriptions, used when the warehouse has no comment. */
  descriptions: Map<string, string>;
}

export async function readDbt(config: DbtConfig): Promise<DbtEnrichment> {
  const manifest = config.manifestPath ? (JSON.parse(await readFile(config.manifestPath, 'utf8')) as DbtManifest) : {};
  const all: Record<string, DbtRelationNode> = { ...(manifest.sources ?? {}), ...(manifest.nodes ?? {}) };
  const lineage: RawLineage[] = [];
  const artifacts: RawArtifact[] = [];
  const descriptions = new Map<string, string>();

  for (const [id, node] of Object.entries(manifest.nodes ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (node.resource_type !== 'model') continue;
    const to = relationOf(node);
    if (!to) continue;
    if (node.description) descriptions.set([...to.namespace, to.name].join('.'), node.description);
    for (const dep of node.depends_on?.nodes ?? []) {
      const from = all[dep] ? relationOf(all[dep]!) : null;
      if (from) lineage.push({ from, to, via: 'dbt', fields: [] });
    }
    void id;
  }

  const semantic = Object.values(manifest.semantic_models ?? {});
  for (const metric of Object.values(manifest.metrics ?? {}).sort((a, b) => a.name.localeCompare(b.name))) {
    const measureName = metric.type_params?.measure?.name;
    const model = semantic.find((s) => s.measures?.some((m) => m.name === measureName));
    const measure = model?.measures?.find((m) => m.name === measureName);
    const rel = model?.node_relation;
    let sql: string | null = null;
    const refs: DatasetRef[] = [];
    if (measure && rel) {
      const where = (metric.filter?.where_filters ?? [])
        .map((f) => f.where_sql_template.replace(/\{\{\s*Dimension\('(?:\w+__)?(\w+)'\)\s*\}\}/g, '$1'))
        .join(' AND ');
      sql = `SELECT ${measure.agg}(${measure.expr ?? measure.name}) FROM ${rel.schema_name}.${rel.alias}${where ? ` WHERE ${where}` : ''}`;
      refs.push({ namespace: [rel.database ?? '', rel.schema_name].filter((s) => s !== ''), name: rel.alias });
    }
    artifacts.push({
      tool: 'dbt',
      path: `${metric.original_file_path ?? 'metrics'}#${metric.name}`,
      name: metric.label ?? metric.name,
      sql,
      refs,
      description: metric.description ?? metric.label ?? null,
    });
  }

  if (config.savedQueriesDir) {
    const files = (await readdir(config.savedQueriesDir).catch(() => [])).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const text = await readFile(join(config.savedQueriesDir, file), 'utf8');
      const name = /^--\s*name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? basename(file, '.sql');
      const description = /^--\s*description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? null;
      const sql = text.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n').trim();
      const refs = [...sql.matchAll(/\b(?:from|join)\s+(\w+)\.(\w+)/gi)].map((m) => ({ namespace: [m[1]!], name: m[2]! }));
      artifacts.push({ tool: 'saved_query', path: `saved_queries/${file}`, name, sql, refs, description });
    }
  }

  return { lineage, artifacts, descriptions };
}
