import {
  EvidenceJoinInput,
  PublishMetricViewInput,
  SampleCheckInput,
  ValidateSqlInput,
  jcsHash,
  parseFieldKey,
  signTaskResult,
  type Policy,
  type SourceKind,
  type Task,
} from '@ctx/protocol';
import { EffectivePolicy, scrubLiterals } from '@ctx/policy';
import { readFileSync } from 'node:fs';
import {
  ApiConnector,
  type ApiSourceConfig,
  BigQueryConnector,
  ClickHouseConnector,
  DatabricksConnector,
  MongoDbConnector,
  MySqlConnector,
  SqlServerConnector,
  RedshiftConnector,
  SnowflakeConnector,
  PostgresConnector,
  RecordedConnector,
  bigQueryErrorClass,
  clickhouseErrorClass,
  databricksErrorClass,
  mongoErrorClass,
  mysqlSourceErrorClass,
  sqlServerSourceErrorClass,
  pgSourceErrorClass,
  readCube,
  readDbt,
  readLookml,
  readMetricViews,
  readPowerBi,
  snowflakeErrorClass,
  type Connector,
  type RawSource,
} from '@ctx/connectors';
import { collectorBinary, loadBrand } from '@ctx/brand';
import type { CollectorConfig, SourceConfig } from './config.ts';
import type { CredentialStore } from './state.ts';
import type { PipelineKeyStore } from './pipeline-keys.ts';
import { buildSnapshot, type BuiltSnapshot } from './payload.ts';
import { runSampleCheck } from './sample-check.ts';
import { sourceOrigins } from './origins.ts';
import { ServerError, type EgressLog, type Transport } from './transport.ts';

export const COLLECTOR_VERSION = '0.1.0';

/** Static credentials from the config, or the customer's OAuth app with tokens from the credential store. */
function apiAuth(source: Extract<SourceConfig, { kind: 'api' }>, store: CredentialStore | undefined): Pick<ApiSourceConfig, 'auth' | 'oauth'> {
  const a = source.auth;
  if (a.type !== 'oauth2') return { auth: a };
  if (a.accessToken) return { auth: { type: 'oauth2', accessToken: a.accessToken } };
  const signIn = `\`${collectorBinary(loadBrand())} auth ${source.id}\``;
  return {
    auth: { type: 'none' },
    oauth: {
      client: { clientId: a.clientId!, clientSecret: a.clientSecret! },
      signIn,
      load: async () => (store ? store.load(source.id) : null),
      save: async (c) => {
        await store?.save(source.id, c);
      },
    },
  };
}

/** The source's time limits from collector.yaml, in the connectors' units. */
export function sourceTimeouts(source: SourceConfig): { connectTimeoutMs: number; statementTimeoutMs: number } {
  return { connectTimeoutMs: source.timeouts.connectSeconds * 1000, statementTimeoutMs: source.timeouts.querySeconds * 1000 };
}

export function connectorFor(source: SourceConfig, credentials?: CredentialStore): Connector {
  const limits = sourceTimeouts(source);
  switch (source.kind) {
    case 'postgres':
      return new PostgresConnector({ connectionString: source.connection, ...limits });
    case 'databricks':
      return new DatabricksConnector({ host: source.host, warehouseId: source.warehouseId, auth: source.auth, sampleRows: source.sampleRows, statementTimeoutMs: limits.statementTimeoutMs });
    case 'snowflake':
      if (source.recording) return new RecordedConnector('snowflake', source.recording);
      return new SnowflakeConnector({
        account: source.account!,
        user: source.user!,
        warehouse: source.warehouse!,
        role: source.role,
        auth: source.auth!.type === 'pat' ? source.auth! : { type: 'keypair', privateKey: source.auth!.privateKey ?? readFileSync(source.auth!.privateKeyPath!, 'utf8'), passphrase: source.auth!.passphrase },
        sampleRows: source.sampleRows,
        baseUrl: source.baseUrl,
        statementTimeoutMs: limits.statementTimeoutMs,
      });
    case 'bigquery':
      if (source.recording) return new RecordedConnector('bigquery', source.recording);
      return new BigQueryConnector({
        projectId: source.projectId!,
        location: source.location,
        auth: source.auth!.type === 'token' ? source.auth! : { type: 'serviceAccount', credentials: source.auth!.credentials ?? readFileSync(source.auth!.credentialsPath!, 'utf8') },
        sampleRows: source.sampleRows,
        baseUrl: source.baseUrl,
        statementTimeoutMs: limits.statementTimeoutMs,
      });
    case 'redshift':
      return new RedshiftConnector({ connectionString: source.connection, ...limits });
    case 'mysql':
      return new MySqlConnector({ connectionString: source.connection, allowPublicKeyRetrieval: source.allowPublicKeyRetrieval, ...limits });
    case 'sqlserver':
      return new SqlServerConnector({ host: source.host, port: source.port, database: source.database, auth: source.auth, encrypt: source.encrypt, trustServerCertificate: source.trustServerCertificate, ...limits });
    case 'clickhouse':
      return new ClickHouseConnector({ url: source.url, user: source.user, password: source.password, sampleRows: source.sampleRows, statementTimeoutMs: limits.statementTimeoutMs });
    case 'mongodb':
      return new MongoDbConnector({ connectionString: source.connection, sampleDocuments: source.sampleDocuments, ...limits });
    case 'api':
      return new ApiConnector({
        ...(source.connector ? { connector: source.connector } : {}),
        ...(source.spec ? { spec: source.spec } : {}),
        ...(source.baseUrl ? { baseUrl: source.baseUrl } : {}),
        config: source.config,
        ...apiAuth(source, credentials),
        ...(source.streams ? { streams: source.streams } : {}),
        sampleRecords: source.sampleRecords,
        allowPrivateHosts: source.allowPrivateHosts,
      });
  }
}

/**
 * Why a call to a source failed, in the classes `collector test` and the heartbeat
 * report: auth, permission, timeout, network, syntax, unknown_object, type or other.
 */
export function sourceErrorClass(kind: SourceConfig['kind'], err: unknown): string {
  if ((err as Error | null)?.name === 'TimeoutError' || (err as Error | null)?.message === 'task timeout') return 'timeout';
  switch (kind) {
    case 'postgres':
    case 'redshift':
      return pgSourceErrorClass(err);
    case 'mysql':
      return mysqlSourceErrorClass(err);
    case 'sqlserver':
      return sqlServerSourceErrorClass(err);
    case 'mongodb':
      return mongoErrorClass(err);
    case 'clickhouse':
      return clickhouseErrorClass(err);
    case 'snowflake':
      return snowflakeErrorClass(err);
    case 'bigquery':
      return bigQueryErrorClass(err);
    case 'databricks':
      return databricksErrorClass(err);
    case 'api':
      return 'other';
  }
}

/** Closes a connector, giving up after a few seconds: a hung source never holds the collector. */
export async function closeConnector(connector: Connector, ms = 5_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([connector.close().catch(() => undefined), new Promise<void>((r) => (timer = setTimeout(r, ms).unref()))]);
  clearTimeout(timer);
}

/** Writes the source's origins (host and port) to the egress log, then opens its connector. */
export async function openConnector(source: SourceConfig, credentials?: CredentialStore, egress?: EgressLog): Promise<Connector> {
  if (egress) {
    const ts = new Date().toISOString();
    for (const o of sourceOrigins(source)) await egress.append({ ts, kind: 'source', source: source.id, sourceKind: source.kind, host: o.host, port: o.port });
  }
  return connectorFor(source, credentials);
}

export async function extractSource(source: SourceConfig, policy: EffectivePolicy, credentials?: CredentialStore, egress?: EgressLog): Promise<RawSource> {
  const connector = await openConnector(source, credentials, egress);
  try {
    const raw = await connector.extract({
      profile: policy.profile,
      scanAllowed: policy.scanAllowed,
      ...(source.include ? { include: source.include } : {}),
      ...(source.exclude ? { exclude: source.exclude } : {}),
    });
    if (source.dbt) {
      const dbt = await readDbt(source.dbt);
      raw.lineage.push(...dbt.lineage);
      raw.artifacts.push(...dbt.artifacts);
      for (const ds of raw.datasets) {
        if (ds.comment === null) ds.comment = dbt.descriptions.get([...ds.namespace, ds.name].join('.')) ?? null;
      }
    }
    const models = [
      source.lookml ? readLookml(source.lookml) : null,
      source.cube ? readCube(source.cube) : null,
      source.powerbi ? readPowerBi(source.powerbi) : null,
      source.metricViews ? readMetricViews(source.metricViews) : null,
    ];
    for (const model of await Promise.all(models)) {
      if (!model) continue;
      raw.artifacts.push(...model.artifacts);
      for (const w of model.warnings) console.error(`${source.id}: ${w}`);
    }
    return raw;
  } finally {
    await closeConnector(connector);
  }
}

export interface SnapshotContext {
  config: CollectorConfig;
  serverPolicy: Policy;
  policyVersion: number;
  collectorId: string;
  privateKeyPem: string;
  /** OAuth tokens kept by `auth <source>`. */
  credentials?: CredentialStore;
  /** Where source connections are logged (host and port). */
  egress?: EgressLog;
  now?: () => Date;
}

export function effectivePolicy(ctx: Pick<SnapshotContext, 'config' | 'serverPolicy'>): EffectivePolicy {
  return new EffectivePolicy(ctx.serverPolicy, ctx.config.policy);
}

export async function buildSourceSnapshot(source: SourceConfig, ctx: SnapshotContext): Promise<BuiltSnapshot> {
  const policy = effectivePolicy(ctx);
  const raw = await extractSource(source, policy, ctx.credentials, ctx.egress);
  return buildSnapshot(raw, policy, {
    source: source.id,
    sourceKind: source.kind as SourceKind,
    takenAt: (ctx.now?.() ?? new Date()).toISOString(),
    collector: { id: ctx.collectorId, version: COLLECTOR_VERSION },
    policyVersion: ctx.policyVersion,
    localPolicyHash: jcsHash(ctx.config.policy),
    privateKeyPem: ctx.privateKeyPem,
  });
}

/** What one source's snapshot came to in a collector round. */
export interface SourceRound {
  id: string;
  status: 'ok' | 'error';
  errorClass?: string;
  message?: string;
}

/**
 * Snapshots every source, one at a time. A source that fails (unreachable, refused,
 * timed out) is reported and skipped, so it never holds the others; `send` failing (the
 * server or the payload policy) still fails the round.
 */
export async function snapshotSources(sources: SourceConfig[], ctx: SnapshotContext, send: (source: SourceConfig, snapshot: BuiltSnapshot) => Promise<void>): Promise<SourceRound[]> {
  const out: SourceRound[] = [];
  for (const source of sources) {
    let snap: BuiltSnapshot;
    try {
      snap = await buildSourceSnapshot(source, ctx);
    } catch (err) {
      const message = scrubLiterals(err instanceof Error ? err.message.split('\n')[0]! : String(err));
      out.push({ id: source.id, status: 'error', errorClass: sourceErrorClass(source.kind, err), message });
      continue;
    }
    await send(source, snap);
    out.push({ id: source.id, status: 'ok' });
  }
  return out;
}

/** Upload protocol: manifest, missing parts, complete. */
export async function uploadSnapshot(snapshot: BuiltSnapshot, transport: Transport): Promise<{ ingestId: string; status: string }> {
  let start: { ingestId: string; needParts: number[] };
  try {
    const res = await transport.send('manifest', 'POST', '/v1/ingest/snapshots', Buffer.from(JSON.stringify(snapshot.manifest)), { ref: 'manifest' });
    start = res.json as typeof start;
  } catch (err) {
    if (err instanceof ServerError && err.code === 'duplicate_ingest') return { ingestId: '', status: 'duplicate' };
    throw err;
  }
  for (const n of start.needParts) {
    const part = snapshot.parts[n];
    if (!part) throw new Error(`server asked for unknown part ${n}`);
    await transport.send('part', 'PUT', `/v1/ingest/snapshots/${start.ingestId}/parts/${n}`, part.body, { ref: `part-${n}`, contentType: 'application/zstd' });
  }
  const done = await transport.send('complete', 'POST', `/v1/ingest/snapshots/${start.ingestId}/complete`, Buffer.from('{}'), { ref: start.ingestId });
  return { ingestId: start.ingestId, status: (done.json as { status?: string } | null)?.status ?? 'queued' };
}

const TASK_TIMEOUTS: Record<string, number> = { 'evidence.join': 120_000, 'validate.sql': 60_000, 'profile.dataset': 300_000, 'publish.metric_view': 180_000, 'check.sample': 180_000 };

export async function executeTask(task: Task, config: CollectorConfig, credentials?: CredentialStore, egress?: EgressLog, stateDir?: string, pipelineKeys?: PipelineKeyStore): Promise<{ status: 'ok' | 'error'; result?: unknown; error?: { code: string; message: string } }> {
  // A pipeline reads its own sources and keeps its own time limit (limits.maxSeconds);
  // the task result is its ledger, and the result stays in this install's destinations.
  if (task.kind === 'pipeline.run') {
    if (!stateDir) return { status: 'error', error: { code: 'unsupported', message: 'pipeline runs need the state directory' } };
    const { executePipelineTask } = await import('./pipelines.ts');
    return executePipelineTask(task.input, { config, stateDir, ...(credentials ? { credentials } : {}), ...(egress ? { egress } : {}), ...(pipelineKeys ? { keys: pipelineKeys } : {}) });
  }
  const source = config.sources.find((s) => s.id === task.source);
  if (!source) return { status: 'error', error: { code: 'unknown_source', message: 'source not configured on this collector' } };
  const connector = await openConnector(source, credentials, egress);
  const timeout = TASK_TIMEOUTS[task.kind] ?? 60_000;
  try {
    const work = (async () => {
      switch (task.kind) {
        case 'evidence.join': {
          if (!connector.joinEvidence) return { status: 'error' as const, error: { code: 'unsupported', message: 'connector has no join evidence' } };
          const input = EvidenceJoinInput.parse(task.input);
          const l = input.left.map(parseFieldKey);
          const r = input.right.map(parseFieldKey);
          const res = await connector.joinEvidence({
            left: { dataset: { namespace: l[0]!.namespace, name: l[0]!.name }, fields: l.map((f) => f.field) },
            right: { dataset: { namespace: r[0]!.namespace, name: r[0]!.name }, fields: r.map((f) => f.field) },
            sampleSize: input.sampleSize,
            seed: input.seed,
          });
          return { status: 'ok' as const, result: { ...res, measuredAt: new Date().toISOString() } };
        }
        case 'validate.sql': {
          if (!connector.validateSql) return { status: 'error' as const, error: { code: 'unsupported', message: 'connector cannot validate SQL' } };
          const input = ValidateSqlInput.parse(task.input);
          return { status: 'ok' as const, result: await connector.validateSql(input.sql, timeout) };
        }
        case 'check.sample': {
          if (!(connector instanceof ApiConnector)) return { status: 'error' as const, error: { code: 'unsupported', message: 'sampled checks run on API sources' } };
          const input = SampleCheckInput.parse(task.input);
          const records = await connector.sampleStream(input.stream, input.sampleSize);
          return { status: 'ok' as const, result: runSampleCheck(records.map((r) => r.properties), input) };
        }
        case 'publish.metric_view': {
          const target = source.kind === 'databricks' ? source.publish?.metricViews : undefined;
          if (!target || !(connector instanceof DatabricksConnector)) return { status: 'error' as const, error: { code: 'not_enabled', message: 'publishing metric views is not enabled for this source in the collector config (publish.metricViews)' } };
          const input = PublishMetricViewInput.parse(task.input);
          return { status: 'ok' as const, result: await connector.publishMetricView(target, input) };
        }
        default:
          return { status: 'error' as const, error: { code: 'unsupported', message: `task kind ${task.kind} not supported by this collector version` } };
      }
    })();
    const timer = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('task timeout')), timeout).unref());
    return await Promise.race([work, timer]);
  } catch (err) {
    const timedOut = sourceErrorClass(source.kind, err) === 'timeout';
    return { status: 'error', error: { code: timedOut ? 'timeout' : 'task_failed', message: scrubLiterals(err instanceof Error ? err.message : String(err)) } };
  } finally {
    await closeConnector(connector);
  }
}

export async function postTaskResult(task: Task, outcome: Awaited<ReturnType<typeof executeTask>>, transport: Transport, privateKeyPem: string): Promise<void> {
  const envelope = signTaskResult({ taskId: task.id, ...outcome }, privateKeyPem);
  await transport.send('task_result', 'POST', `/v1/collector/tasks/${task.id}/result`, Buffer.from(JSON.stringify(envelope)), { ref: task.id });
}
