import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiConnector, MongoDbConnector, PostgresConnector, type Connector } from '@ctx/connectors';
import { ConnectorHttpError } from '@ctx/connector-kit';
import { scrubLiterals } from '@ctx/policy';
import { PipelineRunTaskInput, type Pipeline } from '@ctx/protocol';
import {
  BlobWriter,
  DestinationError,
  DestinationRegistry,
  ExcelFileWriter,
  FabricLakehouseWriter,
  IncompleteFetchError,
  LocalFileWriter,
  PostgresOutputWriter,
  PowerBiWriter,
  SharePointWriter,
  SqlServerOutputWriter,
  azure,
  type DestinationKind,
  type OutputWriter,
  PipelineInvalidError,
  PipelineRefusedError,
  parsePipeline,
  runPipeline,
  type PipelineSources,
  type RunReport,
  type WriteReceipt,
} from '@ctx/pipeline';
import { loadBrand } from '@ctx/brand';
import { ConfigError, type CollectorConfig, type DestinationConfig, type SourceConfig } from './config.ts';
import type { CredentialStore } from './state.ts';
import type { PipelineKeyStore } from './pipeline-keys.ts';
import type { EgressLog } from './transport.ts';
import { COLLECTOR_VERSION, closeConnector, openConnector } from './runner.ts';

// Metric pipelines in the collector: the runner reads the sources configured here
// (rule R1: only the collector opens connections to customer sources), writes the
// result to this install's own destinations and hands back the ledger. The result
// never becomes a task result or a request body to the control plane.

/** A pipeline's source names, bound to the configured sources with the same ids. */
export function collectorSources(config: CollectorConfig, pipeline: Pipeline, credentials?: CredentialStore, egress?: EgressLog): PipelineSources & { close(): Promise<void>; bindAll(): void } {
  const open = new Map<string, Promise<Connector>>();
  const bound = (name: string, kind: 'api' | 'postgres' | 'mongodb'): SourceConfig => {
    const source = config.sources.find((s) => s.id === name);
    if (!source) throw new ConfigError(`pipeline source ${name} is not configured on this collector`);
    if (source.kind !== kind) throw new ConfigError(`pipeline source ${name} is a ${kind} source here, but the collector has it as ${source.kind}`);
    const binding = pipeline.sources[name];
    if (binding?.kind === 'api' && source.kind === 'api' && source.connector !== binding.connector) throw new ConfigError(`pipeline source ${name} expects connector ${binding.connector}`);
    return source;
  };
  const connector = (name: string, kind: 'api' | 'postgres' | 'mongodb'): Promise<Connector> => {
    let c = open.get(name);
    if (!c) {
      c = openConnector(bound(name, kind), credentials, egress);
      open.set(name, c);
    }
    return c;
  };
  return {
    async *readStream(source, stream, { signal }) {
      const api = (await connector(source, 'api')) as ApiConnector;
      try {
        yield* api.readRaw(stream, { signal });
      } catch (err) {
        if (err instanceof ConnectorHttpError) {
          const reason = err.status === 429 ? 'rate_limited' : err.status === 401 || err.status === 403 ? 'auth' : 'other';
          throw new IncompleteFetchError(reason, err.message);
        }
        if (/did not finish after/.test((err as Error).message)) throw new IncompleteFetchError('page_limit', (err as Error).message);
        throw err;
      }
    },
    async query(source, sql, params, { maxRows }) {
      const pg = (await connector(source, 'postgres')) as PostgresConnector;
      return pg.readQuery(sql, params, { maxRows });
    },
    async aggregate(source, input, { maxRows }) {
      const mongo = (await connector(source, 'mongodb')) as MongoDbConnector;
      return { rows: await mongo.readAggregate(input, { maxRows }) };
    },
    /** Checks every binding against the config; throws ConfigError on the first that does not fit. */
    bindAll() {
      for (const [name, b] of Object.entries(pipeline.sources)) bound(name, b.kind);
    },
    async close() {
      for (const c of open.values()) await closeConnector(await c.catch(() => null as never)).catch(() => undefined);
    },
  };
}

/** The product's name as a plain lower-case word, for default schema, folder and model names. */
function productSlug(): string {
  return loadBrand().productName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'metrics';
}

/** A token source for a Microsoft-cloud destination. Token requests carry no result. */
export function azureCredential(auth: { type: 'managedIdentity'; clientId?: string | undefined } | { type: 'workloadIdentity' } | { type: 'servicePrincipal'; tenantId: string; clientId: string; clientSecret: string }, env: NodeJS.ProcessEnv = process.env): azure.TokenCredential {
  if (auth.type === 'servicePrincipal') return new azure.ClientSecretCredential({ tenantId: auth.tenantId, clientId: auth.clientId, clientSecret: auth.clientSecret, authorityHost: env['AZURE_AUTHORITY_HOST'] });
  if (auth.type === 'workloadIdentity') {
    if (!env['AZURE_FEDERATED_TOKEN_FILE']) throw new ConfigError('workloadIdentity needs AZURE_FEDERATED_TOKEN_FILE, AZURE_TENANT_ID and AZURE_CLIENT_ID');
    return azure.credentialFromEnv(env);
  }
  return azure.credentialFromEnv({ ...env, AZURE_FEDERATED_TOKEN_FILE: undefined, ...(auth.clientId ? { AZURE_CLIENT_ID: auth.clientId } : {}) });
}

/** One writer for a configured destination. */
export function destinationWriter(d: DestinationConfig, stateDir: string, env: NodeJS.ProcessEnv = process.env): OutputWriter {
  const workDir = join(stateDir, 'pipeline-tmp');
  switch (d.kind) {
    case 'local':
      return new LocalFileWriter(d.dir ?? join(stateDir, 'results'));
    case 'excel':
      return new ExcelFileWriter(d.dir ?? join(stateDir, 'results'));
    case 'blob':
      return new BlobWriter({
        accountUrl: d.accountUrl,
        container: d.container,
        formats: d.formats,
        prefix: d.prefix,
        workDir,
        auth: d.auth.type === 'sharedKey' ? { kind: 'shared_key', key: { account: d.auth.account, key: d.auth.key } } : { kind: 'token', credential: azureCredential(d.auth, env) },
      });
    case 'sharepoint':
      return new SharePointWriter({ siteId: d.siteId, driveId: d.driveId, folder: d.folder, credential: azureCredential(d.auth, env), graphUrl: d.graphUrl });
    case 'powerbi':
      return new PowerBiWriter({ workspaceId: d.workspaceId, datasetPrefix: d.datasetPrefix ?? loadBrand().productName, credential: azureCredential(d.auth, env), apiUrl: d.apiUrl });
    case 'fabric':
      return new FabricLakehouseWriter({ workspaceId: d.workspaceId, lakehouseId: d.lakehouseId, folder: d.folder ?? productSlug(), tablePrefix: d.tablePrefix, credential: azureCredential(d.auth, env), workDir, oneLakeUrl: d.oneLakeUrl, apiUrl: d.apiUrl });
    case 'sql': {
      const schema = d.schema ?? `${productSlug()}_out`;
      if (d.dialect === 'postgres') return new PostgresOutputWriter({ connectionString: d.connection, schema });
      const auth = d.auth.type === 'managedIdentity' ? { type: 'managedIdentity' as const, credential: azureCredential(d.auth, env) } : d.auth;
      return new SqlServerOutputWriter({ host: d.host, port: d.port, database: d.database, auth, encrypt: d.encrypt, trustServerCertificate: d.trustServerCertificate, schema, flavor: d.dialect });
    }
  }
}

/**
 * This install's result destinations: `local` always, plus the configured ones, with
 * the kinds turned on in `pipelines.writers`. No result may go to the control plane's
 * host or the product's own domain, whatever a destination says.
 */
export function destinations(config: CollectorConfig, stateDir: string, env: NodeJS.ProcessEnv = process.env): DestinationRegistry {
  const writers: Record<string, OutputWriter> = { local: new LocalFileWriter(join(stateDir, 'results')) };
  for (const [name, d] of Object.entries(config.pipelines.destinations)) writers[name] = destinationWriter(d, stateDir, env);
  const domain = loadBrand().domain;
  const forbiddenHosts = [...(config.server ? [new URL(config.server.url).hostname] : []), ...(domain && domain !== 'localhost' ? [domain] : [])];
  const enabledKinds = (Object.entries(config.pipelines.writers) as Array<[DestinationKind, boolean]>).filter(([, on]) => on).map(([k]) => k);
  return new DestinationRegistry(writers, { enabledKinds, forbiddenHosts, licenceTenantId: config.pipelines.licenceTenantId });
}

/** Reads a pipeline from a file, or `<slug>.json` in `pipelines.dir`. */
export async function loadPipelineDocument(ref: string, config?: CollectorConfig): Promise<unknown> {
  const isFile = await stat(ref).then((s) => s.isFile()).catch(() => false);
  const path = isFile ? ref : config?.pipelines.dir ? join(config.pipelines.dir, `${ref.replace(/^pl:/, '').replace(/[^a-z0-9_.-]/g, '')}.json`) : null;
  if (!path) throw new ConfigError(`no pipeline file ${ref} (set pipelines.dir to run by slug)`);
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch (err) {
    throw new ConfigError(`cannot read pipeline ${path}: ${(err as Error).message}`);
  }
}

export interface PipelineRunContext {
  config: CollectorConfig;
  stateDir: string;
  credentials?: CredentialStore;
  egress?: EgressLog;
  params?: Record<string, string | number | boolean>;
  allowUnsigned?: boolean;
  now?: Date;
  /** Pinned and fetched workspace keys; without it, only the keys pinned in the config. */
  keys?: PipelineKeyStore;
  /** Tests: replaces the configured sources. */
  sources?: PipelineSources;
}

/** Runs a pipeline here and writes its result to the pipeline's destinations, all configured in this install. */
export async function runCollectorPipeline(document: unknown, ctx: PipelineRunContext): Promise<RunReport & { receipts: WriteReceipt[] }> {
  const pipeline = parsePipeline(document);
  const registry = destinations(ctx.config, ctx.stateDir);
  // Refused before any source is read when a destination is not set up here, is
  // turned off, points at a forbidden host or signs in to another tenant.
  await registry.preflight(pipeline.output.destinations);
  const own = ctx.sources ? null : collectorSources(ctx.config, pipeline, ctx.credentials, ctx.egress);
  own?.bindAll();
  const spillDir = ctx.config.pipelines.spill ? join(ctx.stateDir, 'pipeline-tmp', `${Date.now().toString(36)}`) : undefined;
  if (spillDir) await mkdir(spillDir, { recursive: true, mode: 0o700 });
  try {
    const report = await runPipeline(document, {
      sources: ctx.sources ?? own!,
      ...(ctx.params ? { params: ctx.params } : {}),
      ...(ctx.now ? { now: ctx.now } : {}),
      trustedKeys: ctx.keys ? await ctx.keys.keysFor(document as { kid?: string }) : ctx.config.pipelines.trustedKeys,
      allowUnsigned: ctx.allowUnsigned ?? ctx.config.pipelines.allowUnsigned,
      memoryLimitMb: ctx.config.pipelines.memoryLimitMb,
      threads: ctx.config.pipelines.threads,
      ...(spillDir ? { spillDir } : {}),
      collectorVersion: COLLECTOR_VERSION,
    });
    const receipts = report.result ? await registry.writeAll(pipeline.output.destinations, report.result, report.ledger, { pipeline: { id: pipeline.id, version: pipeline.version }, signal: AbortSignal.timeout(15 * 60_000) }) : [];
    return { ...report, receipts };
  } finally {
    await own?.close();
    if (spillDir) await rm(spillDir, { recursive: true, force: true });
  }
}

/**
 * The `pipeline.run` task: runs the pipeline, keeps the result in this install's
 * destinations and returns the ledger only (counts and guard outcomes).
 */
export async function executePipelineTask(input: unknown, ctx: Omit<PipelineRunContext, 'params' | 'allowUnsigned'>): Promise<{ status: 'ok' | 'error'; result?: unknown; error?: { code: string; message: string } }> {
  const parsed = PipelineRunTaskInput.safeParse(input);
  if (!parsed.success) return { status: 'error', error: { code: 'invalid_input', message: 'pipeline.run input does not match the schema' } };
  // Unsigned pipelines run only when the local config allows it, whatever the task says.
  const allowUnsigned = parsed.data.allowUnsigned && ctx.config.pipelines.allowUnsigned;
  try {
    const report = await runCollectorPipeline(parsed.data.pipeline, { ...ctx, params: parsed.data.params, allowUnsigned });
    return { status: 'ok', result: report.ledger };
  } catch (err) {
    // Messages here name schema paths, sources and destinations, never row values.
    if (err instanceof PipelineInvalidError) return { status: 'error', error: { code: 'invalid_pipeline', message: err.problems.slice(0, 20).join('; ') } };
    if (err instanceof PipelineRefusedError) return { status: 'error', error: { code: 'pipeline_refused', message: err.reason } };
    if (err instanceof DestinationError) return { status: 'error', error: { code: `destination_${err.code}`, message: err.message } };
    if (err instanceof ConfigError) return { status: 'error', error: { code: 'not_configured', message: err.message } };
    console.error(`pipeline.run failed: ${scrubLiterals(err instanceof Error ? err.message : String(err))}`);
    return { status: 'error', error: { code: 'task_failed', message: 'pipeline run failed; see the collector log' } };
  }
}
