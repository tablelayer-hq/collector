import { z } from 'zod';

// Wire contract between the collector and the control plane.
// Schema ids use the neutral codename and never change with the brand.

export const SNAPSHOT_SCHEMA = 'ctx.snapshot/1';
export const MANIFEST_SCHEMA = 'ctx.snapshot-manifest/1';
export const PROTOCOL_VERSION = '0.1.0';

export const Level = z.enum(['L0', 'L1', 'L2', 'L3']);
export type Level = z.infer<typeof Level>;
export const LEVELS: readonly Level[] = ['L0', 'L1', 'L2', 'L3'];
export const levelRank = (l: Level): number => LEVELS.indexOf(l);
export const minLevel = (a: Level, b: Level): Level => (levelRank(a) <= levelRank(b) ? a : b);
export const maxLevel = (a: Level, b: Level): Level => (levelRank(a) >= levelRank(b) ? a : b);

export const FieldClass = z.enum(['pii.direct', 'pii.indirect', 'secret', 'financial', 'free_text', 'none']);
export type FieldClass = z.infer<typeof FieldClass>;

export const PolicyRule = z.object({
  match: z.string().min(1),
  level: Level.optional(),
  deny: z.boolean().optional(),
  denyName: z.boolean().optional(),
  allowSamples: z.boolean().optional(),
  class: FieldClass.optional(),
});
export type PolicyRule = z.infer<typeof PolicyRule>;

export const Policy = z.object({
  level: Level.default('L2'),
  profile: z.enum(['catalog', 'scan']).default('catalog'),
  scanAllowed: z.boolean().default(false),
  modelDisclosure: z.enum(['L0', 'L1', 'L2']).default('L1'),
  rules: z.array(PolicyRule).default([]),
});
export type Policy = z.infer<typeof Policy>;
export type PolicyInput = z.input<typeof Policy>;

export const LogicalType = z.enum(['string', 'integer', 'number', 'boolean', 'date', 'timestamp', 'time', 'uuid', 'json', 'binary', 'array', 'other']);
export type LogicalType = z.infer<typeof LogicalType>;

export const TopValue = z.object({ v: z.union([z.string(), z.number(), z.boolean()]), n: z.number().nonnegative() });

export const FieldStats = z.object({
  nullFraction: z.number().min(0).max(1).nullable(),
  distinctCount: z.number().nonnegative().nullable(),
  avgLength: z.number().nonnegative().nullable(),
  quality: z.enum(['exact', 'sampled', 'estimated']),
});

export const PayloadField = z.object({
  name: z.string().min(1),
  ordinal: z.number().int().nonnegative(),
  nativeType: z.string(),
  logicalType: LogicalType,
  nullable: z.boolean(),
  comment: z.string().nullable(),
  stats: FieldStats.nullable(),
  range: z.object({ min: z.union([z.string(), z.number()]), max: z.union([z.string(), z.number()]) }).nullable(),
  topValues: z.array(TopValue).nullable(),
  samples: z.array(z.union([z.string(), z.number(), z.boolean()])).nullable(),
  class: FieldClass,
  disclosed: Level,
});
export type PayloadField = z.infer<typeof PayloadField>;

export const ForeignKey = z.object({
  fields: z.array(z.string()).min(1),
  refNamespace: z.array(z.string()),
  ref: z.string(),
  refFields: z.array(z.string()).min(1),
});

export const PayloadDataset = z.object({
  namespace: z.array(z.string()),
  name: z.string().min(1),
  kind: z.enum(['table', 'view', 'materialized_view', 'external', 'model', 'other']),
  rowCount: z.number().nonnegative().nullable(),
  rowCountQuality: z.enum(['exact', 'sampled', 'estimated']).nullable(),
  comment: z.string().nullable(),
  freshnessAt: z.string().datetime().nullable(),
  keys: z.object({
    primary: z.array(z.string()),
    unique: z.array(z.array(z.string())),
    foreign: z.array(ForeignKey),
  }),
  fields: z.array(PayloadField),
});
export type PayloadDataset = z.infer<typeof PayloadDataset>;

export const DatasetRef = z.object({ namespace: z.array(z.string()), name: z.string() });

export const Lineage = z.object({
  from: DatasetRef,
  to: DatasetRef,
  via: z.enum(['dbt', 'view', 'query_log', 'other']),
  fields: z.array(z.object({ from: z.string(), to: z.string(), transform: z.string().optional() })).default([]),
});

export const Usage = z.object({
  dataset: DatasetRef,
  queries30d: z.number().int().nonnegative(),
  fieldsUsed: z.record(z.string(), z.number().int().nonnegative()),
  joins: z.array(z.object({ with: DatasetRef, on: z.array(z.tuple([z.string(), z.string()])), count: z.number().int().nonnegative() })),
  aggregates: z.array(z.object({ fn: z.string(), field: z.string(), filterFields: z.array(z.string()), count: z.number().int().nonnegative() })),
});

export const ModelJoin = z.object({
  left: DatasetRef,
  right: DatasetRef,
  on: z.array(z.tuple([z.string(), z.string()])).min(1),
});

export const Artifact = z.object({
  tool: z.enum(['dbt', 'saved_query', 'prompt_file', 'lookml', 'cube', 'powerbi', 'metric_view', 'bi', 'other']),
  path: z.string(),
  name: z.string(),
  // Definitions found in artifacts (dbt metrics, saved queries) as structure only.
  sql: z.string().nullable(),
  refs: z.array(DatasetRef).default([]),
  description: z.string().nullable(),
  // Joins a semantic model declares (LookML explores, Cube joins, Power BI
  // relationships): left references right, field names on physical tables.
  joins: z.array(ModelJoin).default([]),
});

/**
 * A warehouse role that may read a dataset (names only). The server turns these
 * into suggestions for data domains and roles; optional, so earlier payloads and
 * servers are unaffected.
 */
export const Grant = z.object({ role: z.string().min(1).max(200), dataset: DatasetRef, privilege: z.enum(['select']).default('select') });

export const SnapshotPart = z.object({
  schema: z.literal(SNAPSHOT_SCHEMA),
  source: z.string(),
  part: z.number().int().nonnegative(),
  namespaces: z.array(z.object({ path: z.array(z.string()), comment: z.string().nullable() })),
  datasets: z.array(PayloadDataset),
  lineage: z.array(Lineage).default([]),
  usage: z.array(Usage).default([]),
  artifacts: z.array(Artifact).default([]),
  grants: z.array(Grant).max(50_000).optional(),
});
export type SnapshotPart = z.infer<typeof SnapshotPart>;
export type SnapshotPartInput = z.input<typeof SnapshotPart>;

export const SourceKind = z.enum(['postgres', 'snowflake', 'bigquery', 'databricks', 'redshift', 'mysql', 'sqlserver', 'clickhouse', 'mongodb', 'dbt', 'api']);
export type SourceKind = z.infer<typeof SourceKind>;

export const ManifestPart = z.object({
  n: z.number().int().nonnegative(),
  namespaces: z.array(z.array(z.string())),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(),
  encoding: z.enum(['zstd', 'identity']),
});

export const ManifestBody = z.object({
  schema: z.literal(MANIFEST_SCHEMA),
  source: z.string(),
  sourceKind: SourceKind,
  takenAt: z.string().datetime(),
  collector: z.object({ id: z.string(), version: z.string() }),
  policy: z.object({
    level: Level,
    profile: z.enum(['catalog', 'scan']),
    policyVersion: z.number().int().nonnegative(),
    localPolicyHash: z.string(),
  }),
  complete: z.boolean(),
  parts: z.array(ManifestPart).min(1),
});
export type ManifestBody = z.infer<typeof ManifestBody>;

export const Manifest = ManifestBody.extend({
  contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  signature: z.string().regex(/^ed25519:/),
});
export type Manifest = z.infer<typeof Manifest>;

// Collector tasks.
export const Dialect = z.enum(['snowflake', 'bigquery', 'postgres', 'databricks', 'redshift', 'mysql', 'sqlserver', 'clickhouse']);
export type Dialect = z.infer<typeof Dialect>;

export const EvidenceJoinInput = z.object({
  left: z.array(z.string()).min(1),
  right: z.array(z.string()).min(1),
  sampleSize: z.number().int().positive().max(100_000),
  seed: z.number().int(),
});
export const EvidenceJoinResult = z.object({
  containment: z.number().min(0).max(1),
  sampleSize: z.number().int().nonnegative(),
  matched: z.number().int().nonnegative(),
  targetUniqueness: z.number().min(0).max(1),
  quality: z.enum(['exact', 'sampled']),
  measuredAt: z.string().datetime(),
});

export const ValidateSqlInput = z.object({
  source: z.string(),
  dialect: Dialect,
  sql: z.string().max(100_000),
  purpose: z.enum(['definition', 'draft', 'example']),
  definitionRef: z.string().optional(),
});
export const ValidateSqlResult = z.object({
  status: z.enum(['pass', 'fail']),
  errorClass: z.enum(['syntax', 'unknown_object', 'permission', 'type', 'timeout', 'other']).optional(),
  message: z.string().optional(),
  referenced: z.object({ datasets: z.array(z.string()), fields: z.array(z.string()) }),
});

// Certified metrics written back as a Databricks metric view. The platform
// sends the view's name and YAML; the collector's own config names the catalog and
// schema it may write to, so the target never comes from the server.
export const PublishMetricViewInput = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/),
  yaml: z.string().min(1).max(200_000),
  comment: z.string().max(1000),
});
export const PublishMetricViewResult = z.object({
  view: z.string(),
  action: z.enum(['created', 'replaced']),
});

// API-backed definitions are checked on a bounded record sample in the collector
//: the server turns the definition into this small expression tree, the
// collector evaluates it over sampled records, and only counts come back.
const SampleScalar = z.union([z.string(), z.number(), z.boolean()]);
export type SampleExpr =
  | { op: 'and' | 'or'; args: SampleExpr[] }
  | { op: 'not'; arg: SampleExpr }
  | { op: '=' | '<>' | '<' | '<=' | '>' | '>='; field: string; value: string | number | boolean }
  | { op: 'in' | 'not_in'; field: string; values: Array<string | number | boolean> }
  | { op: 'is_null' | 'not_null'; field: string }
  | { op: 'like' | 'not_like' | 'ilike' | 'not_ilike'; field: string; pattern: string }
  | { op: 'between'; field: string; low: string | number; high: string | number };
export const SampleExpr: z.ZodType<SampleExpr> = z.lazy(() =>
  z.union([
    z.object({ op: z.enum(['and', 'or']), args: z.array(SampleExpr).min(1).max(50) }),
    z.object({ op: z.literal('not'), arg: SampleExpr }),
    z.object({ op: z.enum(['=', '<>', '<', '<=', '>', '>=']), field: z.string(), value: SampleScalar }),
    z.object({ op: z.enum(['in', 'not_in']), field: z.string(), values: z.array(SampleScalar).max(1000) }),
    z.object({ op: z.enum(['is_null', 'not_null']), field: z.string() }),
    z.object({ op: z.enum(['like', 'not_like', 'ilike', 'not_ilike']), field: z.string(), pattern: z.string().max(500) }),
    z.object({ op: z.literal('between'), field: z.string(), low: z.union([z.string(), z.number()]), high: z.union([z.string(), z.number()]) }),
  ]),
);
export const SampleCheckInput = z.object({
  stream: z.string(),
  /** Fields the definition reads; each must occur in the sample. */
  fields: z.array(z.string()).max(200),
  where: SampleExpr.optional(),
  aggregate: z.object({ fn: z.enum(['sum', 'count', 'count_distinct', 'avg', 'min', 'max']), field: z.string().optional() }).optional(),
  sampleSize: z.number().int().min(1).max(1000),
  definitionRef: z.string().optional(),
});
export const SampleCheckResult = z.object({
  status: z.enum(['pass', 'fail']),
  errorClass: z.enum(['unknown_object', 'type', 'other']).optional(),
  message: z.string().optional(),
  sampled: z.number().int().nonnegative(),
  matched: z.number().int().nonnegative(),
  missingFields: z.array(z.string()),
});

export const TaskKind = z.enum(['evidence.join', 'validate.sql', 'profile.dataset', 'publish.metric_view', 'check.sample', 'pipeline.run']);
export type TaskKind = z.infer<typeof TaskKind>;

export const Task = z.object({
  id: z.string(),
  kind: TaskKind,
  source: z.string(),
  input: z.unknown(),
  leaseExpiresAt: z.string().datetime(),
});
export type Task = z.infer<typeof Task>;

export const TaskResultEnvelope = z.object({
  taskId: z.string(),
  status: z.enum(['ok', 'error']),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  contentHash: z.string(),
  signature: z.string(),
});
export type TaskResultEnvelope = z.infer<typeof TaskResultEnvelope>;

export const Heartbeat = z.object({
  version: z.string(),
  uptimeSeconds: z.number().int().nonnegative(),
  sources: z.array(z.object({ id: z.string(), status: z.enum(['ok', 'error', 'unknown']), errorClass: z.string().optional() })),
  counts: z.record(z.string(), z.number().int().nonnegative()),
});

export const RegisterRequest = z.object({
  token: z.string(),
  publicKey: z.string(),
  name: z.string().min(1).max(80),
  version: z.string(),
});
export const RegisterResponse = z.object({
  collectorId: z.string(),
  workspaceId: z.string(),
  serverPolicy: Policy,
  policyVersion: z.number().int().nonnegative(),
});

export const CollectorConfigResponse = z.object({
  serverPolicy: Policy,
  policyVersion: z.number().int().nonnegative(),
  minCollectorVersion: z.string(),
  recommendedCollectorVersion: z.string(),
});

export const IngestStartResponse = z.object({ ingestId: z.string(), needParts: z.array(z.number().int()) });

export const COLLECTOR_ERROR_CODES = [
  'unauthorized',
  'signature_invalid',
  'policy_violation',
  'payload_too_large',
  'duplicate_ingest',
  'validation_failed',
  'collector_outdated',
] as const;
export type CollectorErrorCode = (typeof COLLECTOR_ERROR_CODES)[number];
