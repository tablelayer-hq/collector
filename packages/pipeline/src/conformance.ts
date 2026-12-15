import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { signPipeline, type PipelineInput, type PipelineRunLedger, type PipelineRunResult } from '@ctx/protocol';
import { runPipeline } from './runner.ts';
import { recordedSources, type RecordedInputs } from './sources.ts';

// The conformance suite (fixtures/pipelines): each case is a pipeline, recorded
// inputs, a case file (now, params, signed) and the expected ledger and result. An
// executor conforms when its ledger, without run-specific fields (ids, times,
// durations), and its result equal the expected ones.

export interface ConformanceCase {
  name: string;
  dir: string;
  description: string;
  pipeline: PipelineInput;
  inputs: RecordedInputs;
  now: string;
  params: Record<string, string | number | boolean>;
  signed: boolean;
}

export interface ConformanceOutcome {
  ledger: ReturnType<typeof comparableLedger>;
  result: Pick<PipelineRunResult, 'columns' | 'rows'> | null;
}

const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;

export async function loadCases(root: string): Promise<ConformanceCase[]> {
  const out: ConformanceCase[] = [];
  for (const name of (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const dir = join(root, name);
    const c = await json<{ description: string; now: string; params?: Record<string, string | number | boolean>; signed?: boolean }>(join(dir, 'case.json'));
    out.push({ name, dir, description: c.description, pipeline: await json(join(dir, 'pipeline.json')), inputs: await json(join(dir, 'inputs.json')), now: c.now, params: c.params ?? {}, signed: c.signed ?? false });
  }
  return out;
}

/** The ledger without what changes from run to run. */
export function comparableLedger(l: PipelineRunLedger) {
  const { run: _r, startedAt: _s, finishedAt: _f, collector: _c, ...rest } = l;
  return { ...rest, steps: Object.fromEntries(Object.entries(l.steps).map(([id, s]) => { const { ms: _ms, ...step } = s; return [id, step]; })) };
}

/** Runs one case with this runner; signed cases are signed with the fixture key first. */
export async function runCase(c: ConformanceCase, key: { privateKeyPem: string; publicKey: string }): Promise<ConformanceOutcome> {
  const pipeline = c.signed ? signPipeline(c.pipeline, key.privateKeyPem) : c.pipeline;
  const report = await runPipeline(pipeline, { sources: recordedSources(c.inputs), now: new Date(c.now), params: c.params, trustedKeys: [key.publicKey], allowUnsigned: !c.signed });
  return { ledger: comparableLedger(report.ledger), result: report.result ? { columns: report.result.columns, rows: report.result.rows } : null };
}
