import { z } from 'zod';

// Metric pipelines (ctx.pipeline/1): a declarative, signed document that says what
// to fetch, how to normalise, filter, join and group it, what to report, and which
// guards must pass. It holds no credentials and no data. A run produces a result
// (values; it never leaves the customer's perimeter) and a ledger (counts and guard
// outcomes only; it may go anywhere tasks go). The two are separate types on purpose.

export const PIPELINE_PROTOCOL = 'ctx.pipeline/1';
export const PIPELINE_RUN_SCHEMA = 'ctx.pipeline-run/1';
/** Marks a result body; the transport refuses any body carrying it to a host outside the local destinations. */
export const PIPELINE_RESULT_SCHEMA = 'ctx.pipeline-result/1';

/** Step ids and column names: they become DuckDB identifiers, so they are kept plain. */
const Ident = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, 'lower-case letters, digits and _; starts with a letter');
const Scalar = z.union([z.string().max(1000), z.number().finite(), z.boolean()]);
export const ParamRef = z.object({ param: Ident }).strict();
const ScalarOrParam = z.union([Scalar, ParamRef]);

export const ColumnType = z.enum(['text', 'integer', 'bigint', 'double', 'decimal', 'boolean', 'date', 'timestamp', 'json']);
export type ColumnType = z.infer<typeof ColumnType>;

const Severity = z.enum(['fail', 'warn']);
const guard = <T extends z.ZodRawShape>(shape: T) => z.object({ severity: Severity.optional(), ...shape }).strict();

// Expressions: the tree of `check.sample` (SampleExpr), with params as values and
// set membership over another step's column. SQL three-valued logic throughout.
export type PipelineExpr =
  | { op: 'and' | 'or'; args: PipelineExpr[] }
  | { op: 'not'; arg: PipelineExpr }
  | { op: '=' | '<>' | '<' | '<=' | '>' | '>='; field: string; value: string | number | boolean | { param: string } }
  | { op: 'in' | 'not_in'; field: string; values: Array<string | number | boolean> }
  | { op: 'in' | 'not_in'; field: string; from: { step: string; field: string } }
  | { op: 'is_null' | 'not_null'; field: string }
  | { op: 'like' | 'not_like' | 'ilike' | 'not_ilike'; field: string; pattern: string }
  | { op: 'between'; field: string; low: string | number | { param: string }; high: string | number | { param: string } };
const CmpOp = z.enum(['=', '<>', '<', '<=', '>', '>=']);
export const PipelineExpr: z.ZodType<PipelineExpr> = z.lazy(() =>
  z.union([
    z.object({ op: z.enum(['and', 'or']), args: z.array(PipelineExpr).min(1).max(50) }).strict(),
    z.object({ op: z.literal('not'), arg: PipelineExpr }).strict(),
    z.object({ op: CmpOp, field: Ident, value: ScalarOrParam }).strict(),
    z.object({ op: z.enum(['in', 'not_in']), field: Ident, values: z.array(Scalar).min(1).max(1000) }).strict(),
    z.object({ op: z.enum(['in', 'not_in']), field: Ident, from: z.object({ step: Ident, field: Ident }).strict() }).strict(),
    z.object({ op: z.enum(['is_null', 'not_null']), field: Ident }).strict(),
    z.object({ op: z.enum(['like', 'not_like', 'ilike', 'not_ilike']), field: Ident, pattern: z.string().max(500) }).strict(),
    z.object({ op: z.literal('between'), field: Ident, low: z.union([z.string(), z.number(), ParamRef]), high: z.union([z.string(), z.number(), ParamRef]) }).strict(),
  ]),
);

// Values computed by `derive`.
export type ValueExpr =
  | { field: string }
  | { value: string | number | boolean | null }
  | { param: string }
  | { case: Array<{ when: PipelineExpr; then: ValueExpr | string | number | boolean | null }>; else?: ValueExpr | string | number | boolean | null | undefined }
  | { arith: '+' | '-' | '*' | '/'; left: ValueExpr; right: ValueExpr }
  | { coalesce: ValueExpr[] }
  | { cast: ValueExpr; to: ColumnType };
const Literal = z.union([Scalar, z.null()]);
export const ValueExpr: z.ZodType<ValueExpr> = z.lazy(() =>
  z.union([
    z.object({ field: Ident }).strict(),
    z.object({ value: Literal }).strict(),
    ParamRef,
    z.object({ case: z.array(z.object({ when: PipelineExpr, then: z.union([ValueExpr, Literal]) }).strict()).min(1).max(50), else: z.union([ValueExpr, Literal]).optional() }).strict(),
    z.object({ arith: z.enum(['+', '-', '*', '/']), left: ValueExpr, right: ValueExpr }).strict(),
    z.object({ coalesce: z.array(ValueExpr).min(1).max(20) }).strict(),
    z.object({ cast: ValueExpr, to: ColumnType }).strict(),
  ]),
);

export const ParamSpec = z
  .object({
    type: z.enum(['integer', 'number', 'text', 'boolean', 'date', 'timestamp']),
    default: z.union([Scalar, z.literal('now')]).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    /** Timestamps: `UTC` or a fixed offset such as `+02:00`. */
    timezone: z.string().regex(/^(UTC|[+-]\d{2}:\d{2})$/).optional(),
  })
  .strict();

export const SourceBinding = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('api'), connector: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('postgres') }).strict(),
  z.object({ kind: z.literal('mongodb') }).strict(),
]);

const Columns = z.record(z.string().min(2).max(200), z.object({ name: Ident, type: ColumnType }).strict());

const SinceSpec = z
  .object({
    /** Output column the window applies to (after mapping). */
    field: Ident,
    /** The window ends at `to` (default: the start of the current unit, in `timezone`) and spans `last` units back. Half-open: [from, to). */
    last: z.object({ value: z.number().int().positive().optional(), param: Ident.optional(), unit: z.enum(['hour', 'day']) }).strict().refine((l) => (l.value === undefined) !== (l.param === undefined), { message: 'set value or param' }),
    to: z.union([z.literal('now'), ParamRef]).optional(),
    timezone: z.string().regex(/^(UTC|[+-]\d{2}:\d{2})$/).default('UTC'),
  })
  .strict();

const UniqueGuard = guard({ key: z.array(Ident).min(1) });
const FetchGuards = z
  .object({
    completeness: guard({}).optional(),
    unique: UniqueGuard.optional(),
    types: guard({}).optional(),
  })
  .strict();

const Base = { id: Ident, title: z.string().max(200).optional() };

export const FetchStep = z
  .object({
    ...Base,
    op: z.literal('fetch'),
    source: Ident,
    stream: z.string().min(1).max(100),
    columns: Columns,
    since: SinceSpec.optional(),
    where: PipelineExpr.optional(),
    /** Records the stream marks deleted: dropped and counted (default), or kept with `_deleted`. */
    deleted: z.enum(['drop', 'keep']).default('drop'),
    guards: FetchGuards.default({}),
  })
  .strict();

export const QueryStep = z
  .object({
    ...Base,
    op: z.literal('query'),
    source: Ident,
    /** Postgres: one read-only SELECT with $n parameters. */
    sql: z.string().min(1).max(100_000).optional(),
    /** MongoDB: a collection and an aggregation pipeline (read-only stages only). */
    database: z.string().min(1).max(64).optional(),
    collection: z.string().min(1).max(255).optional(),
    pipeline: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
    params: z.array(ScalarOrParam).max(100).default([]),
    /** Result column → type; MongoDB columns may read a nested `path` (`$.a.b`). */
    columns: z.record(Ident, z.object({ type: ColumnType, path: z.string().optional() }).strict()),
    guards: FetchGuards.omit({ completeness: true }).default({}),
  })
  .strict()
  .refine((s) => Boolean(s.sql) !== Boolean(s.collection), { message: 'set sql (Postgres) or collection and pipeline (MongoDB)' });

const NormalizeOp = z.discriminatedUnion('op', [
  z.object({ op: z.enum(['lower', 'trim', 'nfkc', 'email_canonical']), field: Ident, as: Ident.optional() }).strict(),
  z.object({ op: z.literal('cast'), field: Ident, to: ColumnType, as: Ident.optional() }).strict(),
  z.object({ op: z.literal('minor_to_major'), field: Ident, currencyField: Ident, as: Ident.optional() }).strict(),
  z.object({ op: z.literal('tz'), field: Ident, timezone: z.string().regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$|^UTC$/), as: Ident.optional() }).strict(),
]);
export type NormalizeOp = z.infer<typeof NormalizeOp>;

export const NormalizeStep = z
  .object({ ...Base, op: z.literal('normalize'), input: Ident, ops: z.array(NormalizeOp).min(1).max(50), guards: z.object({ types: guard({}).optional(), changed: guard({}).optional() }).strict().default({}) })
  .strict();

export const FilterStep = z
  .object({
    ...Base,
    op: z.literal('filter'),
    input: Ident,
    predicate: PipelineExpr,
    /** Rows whose predicate is NULL (unknown): kept, dropped (counted as null_predicate), or an error. */
    nulls: z.enum(['keep', 'drop', 'error']).optional(),
    guards: z
      .object({
        domain: guard({ field: Ident.optional(), expected: z.array(Scalar).min(1).max(1000), onUnknown: z.enum(['warn', 'fail']).default('fail'), onUnused: z.enum(['warn', 'fail', 'ignore']).default('warn') }).optional(),
        dropRate: guard({ max: z.number().min(0).max(1) }).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export const JoinStep = z
  .object({
    ...Base,
    op: z.literal('join'),
    left: Ident,
    right: Ident,
    on: z.array(z.object({ left: Ident, right: Ident }).strict()).min(1).max(10),
    type: z.enum(['inner', 'left', 'full', 'anti', 'semi']),
    cardinality: z.enum(['1:1', 'n:1', '1:n', 'n:m']),
    /** Left rows with a NULL key: kept unmatched (left/full/anti), dropped and counted, or an error. */
    keyNulls: z.enum(['keep', 'drop', 'error']).optional(),
    guards: z
      .object({
        matchRate: guard({ min: z.number().min(0).max(1) }).optional(),
        fanout: guard({}).optional(),
        keyTypes: guard({}).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

const Measure = z.union([
  z.object({ fn: z.literal('count'), field: Ident.optional() }).strict(),
  z.object({ fn: z.enum(['count_distinct', 'sum', 'avg', 'min', 'max']), field: Ident }).strict(),
  z.object({ fn: z.literal('ratio'), num: Ident, den: Ident }).strict(),
]);
export type Measure = z.infer<typeof Measure>;

export const AggregateStep = z
  .object({
    ...Base,
    op: z.literal('aggregate'),
    input: Ident,
    groupBy: z.array(z.object({ field: Ident, nullAs: Scalar.optional() }).strict()).max(20),
    measures: z.record(Ident, Measure),
    having: PipelineExpr.optional(),
    guards: z
      .object({
        nullMeasures: guard({ measures: z.array(Ident).optional(), maxShare: z.number().min(0).max(1).optional() }).optional(),
        singleCurrency: guard({ currencyField: Ident, measures: z.array(Ident).optional() }).optional(),
        totalsMatch: guard({ measures: z.array(Ident).min(1) }).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export const DeriveStep = z
  .object({ ...Base, op: z.literal('derive'), input: Ident, columns: z.record(Ident, ValueExpr), guards: z.object({ divByZero: guard({}).optional(), types: guard({}).optional() }).strict().default({}) })
  .strict();

export const UnionStep = z
  .object({ ...Base, op: z.literal('union'), inputs: z.array(Ident).min(2).max(20), distinct: z.boolean().default(false), guards: z.object({ schemaMatch: guard({}).optional() }).strict().default({}) })
  .strict();

export const SqlStep = z
  .object({ ...Base, op: z.literal('sql'), inputs: z.array(Ident).min(1).max(20), sql: z.string().min(1).max(100_000), guards: z.object({}).strict().default({}) })
  .strict();

export const ReportStep = z
  .object({
    ...Base,
    op: z.literal('report'),
    input: Ident,
    columns: z.array(Ident).min(1).max(200),
    sort: z.array(z.object({ field: Ident, desc: z.boolean().optional() }).strict()).default([]),
    format: z.enum(['table', 'series', 'single']).default('table'),
    labels: z.record(Ident, z.string().max(200)).optional(),
    guards: z
      .object({
        nonEmpty: guard({}).optional(),
        expect: guard({ rules: z.array(z.object({ field: Ident, min: z.number().optional(), max: z.number().optional(), notNull: z.boolean().optional() }).strict()).min(1) }).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export const PipelineStep = z.union([FetchStep, QueryStep, NormalizeStep, FilterStep, JoinStep, AggregateStep, DeriveStep, UnionStep, SqlStep, ReportStep]);
export type PipelineStep = z.infer<typeof PipelineStep>;
export type StepOf<K extends PipelineStep['op']> = Extract<PipelineStep, { op: K }>;

/** The steps a step reads. */
export function stepInputs(step: PipelineStep): string[] {
  switch (step.op) {
    case 'fetch':
    case 'query':
      return [];
    case 'join':
      return [step.left, step.right];
    case 'union':
    case 'sql':
      return [...step.inputs];
    case 'filter':
      return [step.input, ...exprSteps(step.predicate)];
    default:
      return [step.input];
  }
}

/** Steps an expression reads through `in`/`not_in` over another step. */
export function exprSteps(e: PipelineExpr): string[] {
  if (e.op === 'and' || e.op === 'or') return e.args.flatMap(exprSteps);
  if (e.op === 'not') return exprSteps(e.arg);
  if ((e.op === 'in' || e.op === 'not_in') && 'from' in e) return [e.from.step];
  return [];
}

const PipelineBody = z
  .object({
    protocol: z.literal(PIPELINE_PROTOCOL),
    id: z.string().regex(/^pl:[a-z0-9][a-z0-9_.-]{0,126}$/),
    version: z.number().int().positive(),
    title: z.string().max(300).optional(),
    derivedFrom: z.array(z.object({ definition: z.string().min(1).max(300), version: z.number().int().positive() }).strict()).max(100).default([]),
    params: z.record(Ident, ParamSpec).default({}),
    sources: z.record(Ident, SourceBinding).default({}),
    steps: z.array(PipelineStep).min(1).max(200),
    output: z.object({ step: Ident, destinations: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)).min(1).max(20) }).strict(),
    guards: z.object({ defaults: z.object({ severity: Severity.default('fail') }).strict().default({ severity: 'fail' }), rowConservation: Severity.default('fail') }).strict().default({ defaults: { severity: 'fail' }, rowConservation: 'fail' }),
    limits: z
      .object({
        maxRowsPerStep: z.number().int().positive().max(1_000_000_000).default(5_000_000),
        maxMemoryMb: z.number().int().min(64).max(1_048_576).default(2048),
        maxSeconds: z.number().int().positive().max(86_400).default(900),
      })
      .strict()
      .default({ maxRowsPerStep: 5_000_000, maxMemoryMb: 2048, maxSeconds: 900 }),
  })
  .strict();

const Signed = {
  hash: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  /** Which workspace key signed it (keys rotate; see PipelineKeys). */
  kid: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
  signature: z.string().regex(/^ed25519:/).optional(),
};

/** A workspace public key that signs pipelines, as the control plane lists them. */
export const PipelineKey = z.object({
  kid: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  /** Ed25519, base64 of the raw 32 bytes. */
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  /** One active key signs; retired keys still verify what they signed; revoked keys verify nothing. */
  status: z.enum(['active', 'retired', 'revoked']),
  alg: z.literal('ed25519').optional(),
  createdAt: z.string().datetime().optional(),
  retiredAt: z.string().datetime().nullable().optional(),
});
export type PipelineKey = z.infer<typeof PipelineKey>;
/** GET /v1/collector/pipeline-keys */
export const PipelineKeysResponse = z.object({ keys: z.array(PipelineKey).max(100) });

/** Structural rules zod cannot express per field: references, uniqueness, null decisions. */
export function pipelineProblems(p: z.infer<typeof PipelineBody>): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const s of p.steps) {
    if (ids.has(s.id)) problems.push(`steps.${s.id}: duplicate step id`);
    ids.add(s.id);
  }
  const params = new Set(Object.keys(p.params));
  const paramRefs = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.flatMap(paramRefs);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o['param'] === 'string' && Object.keys(o).length <= 3) return [o['param'], ...Object.values(o).flatMap(paramRefs)];
      return Object.values(o).flatMap(paramRefs);
    }
    return [];
  };
  for (const s of p.steps) {
    for (const input of stepInputs(s)) if (!ids.has(input)) problems.push(`steps.${s.id}: reads unknown step ${input}`);
    if ((s.op === 'fetch' || s.op === 'query') && !p.sources[s.source]) problems.push(`steps.${s.id}: unknown source ${s.source}`);
    if (s.op === 'fetch' && p.sources[s.source]?.kind !== 'api') problems.push(`steps.${s.id}: fetch reads an api source`);
    if (s.op === 'query') {
      const kind = p.sources[s.source]?.kind;
      if (s.sql && kind !== 'postgres') problems.push(`steps.${s.id}: sql queries run on a postgres source`);
      if (s.collection && kind !== 'mongodb') problems.push(`steps.${s.id}: collection queries run on a mongodb source`);
      if (s.collection && !s.pipeline) problems.push(`steps.${s.id}: set pipeline with collection`);
    }
    for (const ref of paramRefs(s)) if (!params.has(ref)) problems.push(`steps.${s.id}: unknown param ${ref}`);
    if (s.op === 'filter' && s.nulls === undefined && needsNullDecision(s.predicate)) {
      problems.push(`steps.${s.id}: the predicate compares a field; declare nulls: keep | drop | error`);
    }
    if (s.op === 'join') {
      if (s.keyNulls === 'keep' && (s.type === 'inner' || s.type === 'semi')) problems.push(`steps.${s.id}: keyNulls keep needs a left, full or anti join`);
    }
    if (s.op === 'aggregate') {
      for (const [name, m] of Object.entries(s.measures)) {
        if (m.fn === 'ratio' && (!s.measures[m.num] || !s.measures[m.den])) problems.push(`steps.${s.id}: ratio ${name} reads measures that are not defined`);
      }
    }
  }
  const out = p.steps.find((s) => s.id === p.output.step);
  if (!out) problems.push(`output.step: unknown step ${p.output.step}`);
  else if (out.op !== 'report') problems.push('output.step: must be a report step');
  return problems;
}

/** A filter needs an explicit null decision unless it only tests for nulls. */
function needsNullDecision(e: PipelineExpr): boolean {
  if (e.op === 'and' || e.op === 'or') return e.args.some(needsNullDecision);
  if (e.op === 'not') return needsNullDecision(e.arg);
  return e.op !== 'is_null' && e.op !== 'not_null';
}

export const Pipeline = PipelineBody.extend(Signed).superRefine((p, ctx) => {
  for (const message of pipelineProblems(p)) ctx.addIssue({ code: 'custom', message });
});
export type Pipeline = z.infer<typeof Pipeline>;
export type PipelineInput = z.input<typeof Pipeline>;

// The run ledger: counts and guard outcomes only. Every key is from a fixed
// vocabulary and every value is a number, a boolean or an enum, so no row value can
// ride along; the schema is strict and the transport re-checks it.

const Count = z.number().int().nonnegative();
const Counts = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,80}$/), Count);
export const GuardName = z.enum([
  'completeness', 'unique', 'types', 'deleted', 'changed', 'nulls', 'domain', 'dropRate', 'matchRate', 'fanout', 'keyTypes',
  'nullMeasures', 'singleCurrency', 'totalsMatch', 'divByZero', 'schemaMatch', 'nonEmpty', 'expect', 'rowConservation', 'limits', 'opaque',
]);
export type GuardName = z.infer<typeof GuardName>;

/** A guard's outcome; its measurements go into the step's counts. */
export const GuardStatus = z.enum(['pass', 'warn', 'fail']);
export type GuardStatus = z.infer<typeof GuardStatus>;

/**
 * Text built only from fixed templates with guard names and numbers
 * ("matchRate 0.971 >= 0.9"); never a row value or a source error message. Letters,
 * digits, space and _ .,:;()%≥≤<>=+-/[] only: no quotes, no @.
 */
const LedgerText = z.string().regex(/^[A-Za-z0-9_ .,:;()%≥≤<>=+\-/[\]]{1,300}$/);

export const StepLedger = z
  .object({
    op: z.enum(['fetch', 'query', 'normalize', 'filter', 'join', 'aggregate', 'derive', 'union', 'sql', 'report']),
    rows_in: Count,
    rows_out: Count,
    dropped: Counts.default({}),
    added: Counts.default({}),
    /** Step and guard measurements: pages, matched, groups, failed_casts, unknown_values, … */
    counts: Counts.default({}),
    /** Ratios guards measured (match_rate, drop_rate). */
    ratios: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,80}$/), z.number().finite()).default({}),
    complete: z.boolean().optional(),
    opaque: z.boolean().optional(),
    conservation: z.enum(['holds', 'violated', 'unverifiable']),
    window: z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }).strict().optional(),
    guards: z.partialRecord(GuardName, GuardStatus).default({}),
    warning: LedgerText.optional(),
    ms: Count,
  })
  .strict();
export type StepLedger = z.infer<typeof StepLedger>;

export const RunStatus = z.enum(['ok', 'ok_with_warnings', 'failed', 'unverified']);
export type RunStatus = z.infer<typeof RunStatus>;

export const PipelineRunLedger = z
  .object({
    schema: z.literal(PIPELINE_RUN_SCHEMA),
    run: z.string().regex(/^plr_[0-9a-z]{10,40}$/),
    pipeline: z.string().regex(/^pl:[a-z0-9][a-z0-9_.-]{0,126}@\d+$/),
    pipelineHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    executor: z.enum(['verified-runner', 'self-reported']),
    signed: z.boolean(),
    status: RunStatus,
    startedAt: z.string().datetime(),
    finishedAt: z.string().datetime(),
    /** The first window a fetch resolved, as in the step's ledger. */
    window: z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }).strict().optional(),
    failure: z
      .object({ step: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/).optional(), guard: GuardName.optional(), code: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/), message: LedgerText })
      .strict()
      .optional(),
    warnings: Count,
    steps: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/), StepLedger),
    result: z.object({ rows: Count, columns: Count }).strict().optional(),
    collector: z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) }).strict().optional(),
  })
  .strict();
export type PipelineRunLedger = z.infer<typeof PipelineRunLedger>;

/** A run's result: values. It stays local; only local destinations may receive it. */
export const PipelineRunResult = z
  .object({
    schema: z.literal(PIPELINE_RESULT_SCHEMA),
    run: z.string(),
    pipeline: z.string(),
    format: z.enum(['table', 'series', 'single']),
    columns: z.array(z.object({ name: z.string(), type: z.string(), label: z.string().optional() })),
    rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  })
  .strict();
export type PipelineRunResult = z.infer<typeof PipelineRunResult>;

// The daemon task: run a pipeline and return the ledger only.
export const PipelineRunTaskInput = z
  .object({
    pipeline: z.unknown(),
    params: z.record(Ident, Scalar).default({}),
    /** Overrides for result destinations are not accepted: the pipeline and the local config decide. */
    allowUnsigned: z.boolean().default(false),
  })
  .strict();
export const PipelineRunTaskResult = PipelineRunLedger;
