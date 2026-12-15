import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { PIPELINE_PROTOCOL, PIPELINE_RESULT_SCHEMA, PIPELINE_RUN_SCHEMA, Pipeline, PipelineKeysResponse, PipelineRunLedger, PipelineRunResult } from '../src/pipeline.ts';

// JSON Schema for the pipeline protocol, generated from the zod schemas so the two
// never drift (a test compares them). Run: node packages/protocol/scripts/export-schemas.ts

export function pipelineJsonSchemas(): Record<string, unknown> {
  const doc = (schema: z.ZodType, id: string, title: string) => ({
    ...(z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Record<string, unknown>),
    $id: `https://schemas.invalid/${id}.json`,
    title,
  });
  return {
    'pipeline.schema.json': doc(Pipeline, PIPELINE_PROTOCOL, 'Metric pipeline'),
    'pipeline-run.schema.json': doc(PipelineRunLedger, PIPELINE_RUN_SCHEMA, 'Pipeline run ledger'),
    'pipeline-result.schema.json': doc(PipelineRunResult, PIPELINE_RESULT_SCHEMA, 'Pipeline run result'),
    'pipeline-keys.schema.json': doc(PipelineKeysResponse, 'ctx.pipeline-keys/1', 'Workspace pipeline signing keys (GET /v1/collector/pipeline-keys)'),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const [name, schema] of Object.entries(pipelineJsonSchemas())) {
    writeFileSync(new URL(`../schemas/${name}`, import.meta.url), `${JSON.stringify(schema, null, 2)}\n`);
  }
}
