import { randomBytes } from 'node:crypto';
import { PIPELINE_RESULT_SCHEMA, PIPELINE_RUN_SCHEMA, PipelineRunLedger, type PipelineRunResult, type RunStatus, type StepLedger } from '@ctx/protocol';
import { GuardFailure, StepRecorder, ledgerText } from './ledger.ts';
import { plan as makePlan, type Plan, type PlanOptions } from './plan.ts';
import { MemoryLimitError, PipelineSession } from './session.ts';
import type { PipelineSources } from './sources.ts';
import { qi } from './sql.ts';
import { runStep } from './steps.ts';

// Runs a pipeline: plan, one locked DuckDB session, each step in order with its
// ledger, then the report table as the result. A failed guard stops the run with no
// result: a number that did not pass its guards is never produced.

export interface RunOptions extends PlanOptions {
  sources: PipelineSources;
  /** Caps the pipeline's own limits.maxMemoryMb. */
  memoryLimitMb?: number;
  threads?: number;
  spillDir?: string;
  collectorVersion?: string;
}

/** What a run produces. `result` and `diagnostics` hold values and stay local; `ledger` holds counts only. */
export interface RunReport {
  ledger: PipelineRunLedger;
  result: PipelineRunResult | null;
  diagnostics: Record<string, Record<string, unknown>>;
}

export function newRunId(now = Date.now()): string {
  return `plr_${now.toString(36)}${randomBytes(8).toString('hex')}`;
}

function jsonValue(v: unknown): string | number | boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

async function readResult(session: PipelineSession, p: Plan, run: string): Promise<PipelineRunResult> {
  const report = p.pipeline.steps.find((s) => s.id === p.pipeline.output.step);
  if (!report || report.op !== 'report') throw new Error('output step is not a report');
  const reader = await session.conn.runAndReadAll(`SELECT * FROM ${qi(report.id)}`);
  const names = reader.columnNames();
  const types = reader.columnTypes();
  return {
    schema: PIPELINE_RESULT_SCHEMA,
    run,
    pipeline: `${p.pipeline.id}@${p.pipeline.version}`,
    format: report.format,
    columns: names.map((name, i) => ({ name, type: types[i]!.toString(), ...(report.labels?.[name] ? { label: report.labels[name] } : {}) })),
    rows: reader.getRowsJS().map((row) => row.map(jsonValue)),
  };
}

export async function runPipeline(input: unknown, options: RunOptions): Promise<RunReport> {
  const p = makePlan(input, options);
  const startedAt = new Date();
  const run = newRunId(startedAt.getTime());
  const { limits, guards } = p.pipeline;
  const session = await PipelineSession.open({
    memoryLimitMb: Math.min(limits.maxMemoryMb, options.memoryLimitMb ?? Infinity),
    threads: options.threads ?? 2,
    spillDir: options.spillDir,
  });
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort(new Error('pipeline time limit'));
    session.interrupt();
  }, limits.maxSeconds * 1000).unref();

  const steps: Record<string, StepLedger> = {};
  const diagnostics: RunReport['diagnostics'] = {};
  let failure: PipelineRunLedger['failure'];
  let warnings = 0;
  let opaque = false;
  let result: PipelineRunResult | null = null;
  try {
    for (const step of p.order) {
      const rec = new StepRecorder(step.id, step.op, guards.defaults.severity);
      try {
        if (timedOut) throw new GuardFailure(step.id, 'limits', 'timeout', `limits: over ${limits.maxSeconds} s`);
        await runStep(step, { session, plan: p, sources: options.sources, signal: abort.signal, rec, maxRows: limits.maxRowsPerStep, conservation: guards.rowConservation });
        if (rec.ledger.rows_out > limits.maxRowsPerStep) throw new GuardFailure(step.id, 'limits', 'max_rows', `limits: more than ${limits.maxRowsPerStep} rows`);
      } catch (err) {
        if (err instanceof GuardFailure) {
          failure = { step: err.step, ...(err.guard ? { guard: err.guard } : {}), code: err.code, message: ledgerText(err.message) };
        } else if (timedOut) {
          failure = { step: step.id, guard: 'limits', code: 'timeout', message: ledgerText(`limits: over ${limits.maxSeconds} s`) };
        } else if (err instanceof MemoryLimitError) {
          failure = { step: step.id, guard: 'limits', code: 'memory_limit', message: ledgerText(`limits: over the memory limit of ${limits.maxMemoryMb} MB`) };
          rec.diagnostics['error'] = err.message;
        } else {
          // Source and engine errors can quote values: their text stays in the local diagnostics.
          rec.diagnostics['error'] = err instanceof Error ? err.message : String(err);
          failure = { step: step.id, code: 'step_error', message: ledgerText(`${step.op} step failed`) };
        }
        steps[step.id] = rec.finish();
        if (Object.keys(rec.diagnostics).length) diagnostics[step.id] = rec.diagnostics;
        break;
      }
      steps[step.id] = rec.finish();
      warnings += rec.warningCount;
      opaque ||= rec.ledger.opaque === true;
      if (Object.keys(rec.diagnostics).length) diagnostics[step.id] = rec.diagnostics;
    }
    if (!failure) result = await readResult(session, p, run);
  } finally {
    clearTimeout(timer);
    session.close();
  }

  const status: RunStatus = failure ? 'failed' : !p.signed || opaque ? 'unverified' : warnings > 0 ? 'ok_with_warnings' : 'ok';
  const firstWindow = p.order.map((s) => steps[s.id]?.window).find(Boolean);
  const ledger = PipelineRunLedger.parse({
    schema: PIPELINE_RUN_SCHEMA,
    run,
    pipeline: `${p.pipeline.id}@${p.pipeline.version}`,
    pipelineHash: p.hash,
    executor: 'verified-runner',
    signed: p.signed,
    status,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    ...(firstWindow ? { window: firstWindow } : {}),
    ...(failure ? { failure } : {}),
    warnings,
    steps,
    ...(result ? { result: { rows: result.rows.length, columns: result.columns.length } } : {}),
    ...(options.collectorVersion ? { collector: { version: options.collectorVersion } } : {}),
  });
  return { ledger, result, diagnostics };
}
