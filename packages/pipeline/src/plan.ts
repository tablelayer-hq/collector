import { Pipeline, computePipelineHash, stepInputs, verifyPipeline, type PipelineInput, type PipelineStep, type StepOf, type TrustedPipelineKey } from '@ctx/protocol';
import { lit, type ParamValues } from './sql.ts';

// The planner: validate the document, order the steps (a DAG, ties in declared
// order), bind params and resolve every fetch window to fixed UTC bounds before any
// source is read, so the ledger records exactly what was asked.

export class PipelineInvalidError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid pipeline: ${problems.join('; ')}`);
    this.problems = problems;
  }
}

/** The signature did not verify, or the pipeline is unsigned and unsigned runs are not allowed. */
export class PipelineRefusedError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface Plan {
  pipeline: Pipeline;
  hash: string;
  signed: boolean;
  order: PipelineStep[];
  params: ParamValues;
  windows: Record<string, { from: Date; to: Date }>;
}

export function parsePipeline(input: unknown): Pipeline {
  const parsed = Pipeline.safeParse(input);
  if (!parsed.success) throw new PipelineInvalidError(parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)));
  return parsed.data;
}

/** Steps in run order: every step after the steps it reads. */
export function orderSteps(steps: PipelineStep[]): PipelineStep[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const done = new Set<string>();
  const out: PipelineStep[] = [];
  while (out.length < steps.length) {
    const next = steps.find((s) => !done.has(s.id) && stepInputs(s).every((i) => done.has(i) || !byId.has(i)));
    if (!next) throw new PipelineInvalidError([`steps form a cycle: ${steps.filter((s) => !done.has(s.id)).map((s) => s.id).join(', ')}`]);
    done.add(next.id);
    out.push(next);
  }
  return out;
}

const offsetMinutes = (tz: string): number => {
  if (tz === 'UTC') return 0;
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(tz)!;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
};

/** Start of the hour or day containing `at`, in a fixed-offset zone. */
function floorTo(at: Date, unit: 'hour' | 'day', tz: string): Date {
  const off = offsetMinutes(tz) * 60_000;
  const local = new Date(at.getTime() + off);
  if (unit === 'day') local.setUTCHours(0, 0, 0, 0);
  else local.setUTCMinutes(0, 0, 0);
  return new Date(local.getTime() - off);
}

function bindParams(p: Pipeline, given: Record<string, string | number | boolean>, now: Date): ParamValues {
  const out: ParamValues = {};
  const problems: string[] = [];
  for (const name of Object.keys(given)) if (!p.params[name]) problems.push(`params.${name}: not declared by the pipeline`);
  for (const [name, spec] of Object.entries(p.params)) {
    const raw = given[name] ?? spec.default;
    if (raw === undefined) {
      problems.push(`params.${name}: required`);
      continue;
    }
    switch (spec.type) {
      case 'integer':
      case 'number': {
        const n = typeof raw === 'number' ? raw : Number(raw);
        if (!Number.isFinite(n) || (spec.type === 'integer' && !Number.isInteger(n))) problems.push(`params.${name}: expected ${spec.type === 'integer' ? 'an integer' : 'a number'}`);
        else if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) problems.push(`params.${name}: out of range`);
        else out[name] = { sql: lit(n), value: n };
        break;
      }
      case 'boolean': {
        const b = raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null;
        if (b === null) problems.push(`params.${name}: expected true or false`);
        else out[name] = { sql: lit(b), value: b };
        break;
      }
      case 'text':
        out[name] = { sql: lit(String(raw)), value: String(raw) };
        break;
      case 'date': {
        const d = raw === 'now' ? now.toISOString().slice(0, 10) : String(raw);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) problems.push(`params.${name}: expected YYYY-MM-DD`);
        else out[name] = { sql: `DATE ${lit(d)}`, value: d };
        break;
      }
      case 'timestamp': {
        const t = raw === 'now' ? now : new Date(String(raw));
        if (Number.isNaN(t.getTime()) || (raw !== 'now' && !/(Z|[+-]\d{2}:\d{2})$/.test(String(raw)))) problems.push(`params.${name}: expected an ISO timestamp with a zone`);
        else out[name] = { sql: `TIMESTAMPTZ ${lit(t.toISOString())}`, value: t.toISOString() };
        break;
      }
    }
  }
  if (problems.length) throw new PipelineInvalidError(problems);
  return out;
}

function resolveWindow(step: StepOf<'fetch'>, params: ParamValues, now: Date): { from: Date; to: Date } | undefined {
  const since = step.since;
  if (!since) return undefined;
  const n = since.last.value ?? Number(params[since.last.param!]?.value);
  if (!Number.isInteger(n) || n <= 0) throw new PipelineInvalidError([`steps.${step.id}.since: the window length must be a positive integer`]);
  const end = since.to && since.to !== 'now' ? new Date(String(params[since.to.param]?.value)) : floorTo(now, since.last.unit, since.timezone);
  const span = (since.last.unit === 'day' ? 86_400_000 : 3_600_000) * n;
  return { from: new Date(end.getTime() - span), to: end };
}

export interface PlanOptions {
  params?: Record<string, string | number | boolean>;
  now?: Date;
  /** Workspace keys whose signatures this runner accepts: `{kid, publicKey, status}` or bare base64 Ed25519 keys. */
  trustedKeys?: readonly TrustedPipelineKey[];
  /** Run an unsigned pipeline; the run is marked `unverified`. */
  allowUnsigned?: boolean;
}

export function plan(input: unknown, options: PlanOptions = {}): Plan {
  const pipeline = parsePipeline(input);
  const check = verifyPipeline(input as PipelineInput, options.trustedKeys ?? []);
  let signed = check.ok;
  if (!check.ok) {
    if (check.reason !== 'unsigned') throw new PipelineRefusedError(check.reason, `pipeline signature check failed (${check.reason}${check.reason === 'unknown_kid' || check.reason === 'key_revoked' ? `: ${(input as { kid?: string }).kid}` : ''})`);
    if (!options.allowUnsigned) throw new PipelineRefusedError('unsigned', 'pipeline is unsigned; pass --allow-unsigned to run it as unverified');
    signed = false;
  }
  const now = options.now ?? new Date();
  const order = orderSteps(pipeline.steps);
  const params = bindParams(pipeline, options.params ?? {}, now);
  const windows: Plan['windows'] = {};
  for (const s of order) {
    if (s.op !== 'fetch') continue;
    const w = resolveWindow(s, params, now);
    if (w) windows[s.id] = w;
  }
  return { pipeline, hash: computePipelineHash(input as PipelineInput), signed, order, params, windows };
}
