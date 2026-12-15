import { stepInputs, type PipelineStep } from '@ctx/protocol';
import type { Plan } from './plan.ts';
import { compileExpr } from './sql.ts';

// `pipeline explain`: the run order, what each step reads and does, its null
// decisions and guards, and the resolved windows. Nothing is read from a source.

function describe(s: PipelineStep, p: Plan): string[] {
  const out: string[] = [];
  const pred = (e: Parameters<typeof compileExpr>[0]) => compileExpr(e, p.params, (f) => f);
  switch (s.op) {
    case 'fetch': {
      out.push(`read ${s.source}/${s.stream} (all pages), ${Object.keys(s.columns).length} columns, deleted records: ${s.deleted}`);
      const w = p.windows[s.id];
      if (w) out.push(`window ${s.since!.field} in [${w.from.toISOString()}, ${w.to.toISOString()})`);
      if (s.where) out.push(`where ${pred(s.where)} (NULL drops, counted)`);
      break;
    }
    case 'query':
      out.push(s.sql ? `read-only SELECT on ${s.source} with ${s.params.length} params` : `aggregate ${s.collection} on ${s.source}`);
      break;
    case 'normalize':
      out.push(s.ops.map((o) => `${o.op}(${o.field})${o.as ? ` as ${o.as}` : ''}`).join(', '));
      break;
    case 'filter':
      out.push(`keep where ${pred(s.predicate)}; NULL predicate: ${s.nulls ?? 'n/a'}`);
      break;
    case 'join':
      out.push(`${s.type} join ${s.left} with ${s.right} on ${s.on.map((k) => `${k.left} = ${k.right}`).join(' and ')}, ${s.cardinality}, NULL keys: ${s.keyNulls ?? (s.type === 'inner' || s.type === 'semi' ? 'drop' : 'keep')}`);
      break;
    case 'aggregate':
      out.push(`group by ${s.groupBy.map((g) => g.field + (g.nullAs !== undefined ? ` (NULL as ${JSON.stringify(g.nullAs)})` : '')).join(', ') || '(all rows)'}; measures ${Object.keys(s.measures).join(', ')}`);
      if (s.having) out.push(`having ${pred(s.having)}`);
      break;
    case 'derive':
      out.push(`adds ${Object.keys(s.columns).join(', ')}`);
      break;
    case 'union':
      out.push(`union${s.distinct ? ' distinct' : ' all'} by name`);
      break;
    case 'sql':
      out.push('opaque SQL: rows counted, not proved; the run is unverified');
      break;
    case 'report':
      out.push(`columns ${s.columns.join(', ')}${s.sort.length ? `; sort ${s.sort.map((x) => x.field + (x.desc ? ' desc' : '')).join(', ')}` : ''}`);
      break;
  }
  const guards = Object.keys(s.guards ?? {});
  if (guards.length) out.push(`guards: ${guards.join(', ')}`);
  return out;
}

export function explain(p: Plan): string {
  const lines = [
    `${p.pipeline.id}@${p.pipeline.version} ${p.hash} ${p.signed ? 'signed' : 'unsigned (runs as unverified)'}`,
    `${p.order.length} steps; output ${p.pipeline.output.step} to ${p.pipeline.output.destinations.join(', ')}; limits ${p.pipeline.limits.maxRowsPerStep} rows/step, ${p.pipeline.limits.maxMemoryMb} MB, ${p.pipeline.limits.maxSeconds} s`,
  ];
  p.order.forEach((s, i) => {
    const inputs = stepInputs(s);
    lines.push(`${String(i + 1).padStart(2)}. ${s.id} (${s.op})${inputs.length ? ` <- ${inputs.join(', ')}` : ''}`);
    for (const d of describe(s, p)) lines.push(`      ${d}`);
  });
  return lines.join('\n');
}
