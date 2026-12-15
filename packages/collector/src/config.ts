import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { Policy } from '@ctx/protocol';

// Collector configuration file. `${VAR}` placeholders are filled
// from the environment so secrets never sit in the file.

const NamespaceSel = z.union([z.string().transform((s) => s.split('.')), z.array(z.string())]);

// Time limits per source (seconds). A source that stops answering fails its snapshot or
// task with error class `timeout`; the other sources and the task loop keep going.
export const DEFAULT_TIMEOUTS = { connectSeconds: 15, querySeconds: 120 } as const;
const Timeouts = z
  .object({
    /** Opening a connection, login included. HTTP sources count it in each request. */
    connectSeconds: z.number().int().min(1).max(300).default(DEFAULT_TIMEOUTS.connectSeconds),
    /** One statement or API request: server-side where supported, with a client-side guard. */
    querySeconds: z.number().int().min(1).max(3600).default(DEFAULT_TIMEOUTS.querySeconds),
  })
  .default(DEFAULT_TIMEOUTS);

const SourceBase = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  timeouts: Timeouts,
  include: z.array(NamespaceSel).optional(),
  exclude: z.array(NamespaceSel).optional(),
  dbt: z
    .object({ manifestPath: z.string().optional(), savedQueriesDir: z.string().optional() })
    .refine((d) => d.manifestPath || d.savedQueriesDir, { message: 'set manifestPath, savedQueriesDir or both' })
    .optional(),
  // Semantic models whose measures and joins describe this source's tables.
  lookml: z.object({ projectDir: z.string() }).optional(),
  cube: z.object({ modelDir: z.string() }).optional(),
  powerbi: z.object({ modelPath: z.string() }).optional(),
  metricViews: z.object({ dir: z.string() }).optional(),
});

// API credentials; values come from `${VAR}` placeholders in the file.
const ApiAuth = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bearer'), token: z.string().min(1) }),
  z.object({ type: z.literal('apiKey'), apiKey: z.string().min(1) }),
  z.object({ type: z.literal('basic'), username: z.string().min(1), password: z.string() }),
  // A technical OAuth client (SAP S/4HANA Cloud, Datasphere): the collector fetches its own tokens.
  z.object({ type: z.literal('oauth2ClientCredentials'), clientId: z.string().min(1), clientSecret: z.string().min(1) }),
  // A login that returns session cookies (SAP Business One Service Layer).
  z.object({ type: z.literal('session'), username: z.string().min(1), password: z.string() }),
  // OAuth: a current access token, or the customer's own OAuth app. With a client,
  // `auth <source>` signs in through the browser once; the collector keeps the tokens
  // in its state directory and refreshes them.
  z
    .object({
      type: z.literal('oauth2'),
      accessToken: z.string().min(1).optional(),
      clientId: z.string().min(1).optional(),
      clientSecret: z.string().min(1).optional(),
      /** Local port the sign-in redirect comes back to: http://127.0.0.1:<port>/callback. */
      redirectPort: z.number().int().min(1024).max(65535).default(8765),
    })
    .refine((a) => Boolean(a.accessToken) !== Boolean(a.clientId && a.clientSecret), { message: 'set accessToken, or clientId and clientSecret' }),
  z.object({ type: z.literal('none') }),
]);

// Credentials travel with every request, so plain HTTP is accepted only on loopback
// (as for Databricks and ClickHouse).
const ApiOrigin = z
  .string()
  .url()
  .refine((u) => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(u), { message: 'must be an https:// URL (http only on 127.0.0.1 or localhost)' });

export const SourceConfig = z.discriminatedUnion('kind', [
  SourceBase.extend({ kind: z.literal('postgres'), connection: z.string().min(1) }),
  // Snowflake: live over the SQL API (key pair or programmatic access token), or a recorded fixture.
  SourceBase.extend({
    kind: z.literal('snowflake'),
    recording: z.string().optional(),
    account: z.string().optional(),
    user: z.string().optional(),
    warehouse: z.string().optional(),
    role: z.string().optional(),
    auth: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('keypair'), privateKey: z.string().optional(), privateKeyPath: z.string().optional(), passphrase: z.string().optional() }).refine((a) => Boolean(a.privateKey) !== Boolean(a.privateKeyPath), { message: 'set privateKey or privateKeyPath' }),
        z.object({ type: z.literal('pat'), token: z.string().min(1) }),
      ])
      .optional(),
    sampleRows: z.number().int().min(1000).max(1_000_000).default(100_000),
    // Another API origin instead of https://<account>.snowflakecomputing.com: a proxy, a private endpoint or a test stand-in.
    baseUrl: ApiOrigin.optional(),
  }).refine((s) => Boolean(s.recording) || Boolean(s.account && s.user && s.warehouse && s.auth), { message: 'set recording, or account, user, warehouse and auth' }),
  // BigQuery: live over the REST API (service account key or access token), or a recorded fixture.
  SourceBase.extend({
    kind: z.literal('bigquery'),
    recording: z.string().optional(),
    projectId: z.string().optional(),
    location: z.string().optional(),
    auth: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('serviceAccount'), credentials: z.string().optional(), credentialsPath: z.string().optional() }).refine((a) => Boolean(a.credentials) !== Boolean(a.credentialsPath), { message: 'set credentials or credentialsPath' }),
        z.object({ type: z.literal('token'), accessToken: z.string().min(1) }),
      ])
      .optional(),
    sampleRows: z.number().int().min(1000).max(1_000_000).default(100_000),
    // Another API origin instead of https://bigquery.googleapis.com: a proxy, a private endpoint or a test stand-in.
    baseUrl: ApiOrigin.optional(),
  }).refine((s) => Boolean(s.recording) || Boolean(s.projectId && s.auth), { message: 'set recording, or projectId and auth' }),
  SourceBase.extend({ kind: z.literal('redshift'), connection: z.string().min(1) }),
  SourceBase.extend({
    kind: z.literal('mysql'),
    connection: z.string().min(1),
    // Fetch the server's RSA key for caching_sha2_password logins without TLS. Off by default: on a
    // connection without TLS anyone on the path can swap the key and recover the password (README).
    allowPublicKeyRetrieval: z.boolean().default(false),
  }),
  SourceBase.extend({
    kind: z.literal('sqlserver'),
    // SQL Server, Azure SQL Database or Managed Instance, or a Fabric SQL endpoint: one database per source.
    host: z.string().min(1).refine((h) => !/[\s/]/.test(h), { message: 'host is a name or address, without a scheme or path' }),
    port: z.number().int().min(1).max(65535).default(1433),
    database: z.string().min(1),
    auth: z.discriminatedUnion('type', [
      z.object({ type: z.literal('sql'), user: z.string().min(1), password: z.string() }),
      // Microsoft Entra ID: an app registration (service principal) with a client secret, or a current access token.
      z.object({ type: z.literal('entraServicePrincipal'), tenantId: z.string().min(1), clientId: z.string().min(1), clientSecret: z.string().min(1) }),
      z.object({ type: z.literal('entraToken'), token: z.string().min(1) }),
    ]),
    // TLS is on and the certificate is verified unless these say otherwise; `collector test` warns.
    encrypt: z.boolean().default(true),
    trustServerCertificate: z.boolean().default(false),
  }),
  SourceBase.extend({ kind: z.literal('clickhouse'), url: z.string().url(), user: z.string().min(1), password: z.string(), sampleRows: z.number().int().min(1000).max(1_000_000).default(100_000) }),
  SourceBase.extend({ kind: z.literal('mongodb'), connection: z.string().min(1), sampleDocuments: z.number().int().min(10).max(10_000).default(1000) }),
  SourceBase.extend({
    kind: z.literal('databricks'),
    host: z.string().url(),
    warehouseId: z.string().min(1),
    // A personal access token, or a service principal's OAuth client (machine to machine).
    auth: z.discriminatedUnion('type', [
      z.object({ type: z.literal('token'), token: z.string().min(1) }),
      z.object({ type: z.literal('oauth'), clientId: z.string().min(1), clientSecret: z.string().min(1) }),
    ]),
    sampleRows: z.number().int().min(1000).max(1_000_000).default(100_000),
    // Certified metrics may be written back as metric views, only into this schema. Off when unset.
    publish: z.object({ metricViews: z.object({ catalog: z.string().regex(/^[A-Za-z0-9_]+$/), schema: z.string().regex(/^[A-Za-z0-9_]+$/) }) }).optional(),
  }),
  SourceBase.extend({
    kind: z.literal('api'),
    connector: z.string().optional(),
    spec: z.string().optional(),
    // Another host for the same connector: a vendor sandbox, a proxy, or a local stand-in.
    baseUrl: z.string().url().optional(),
    config: z.record(z.string(), z.unknown()).default({}),
    auth: ApiAuth,
    streams: z.array(z.string()).optional(),
    sampleRecords: z.number().int().min(1).max(1000).default(200),
    allowPrivateHosts: z.boolean().default(false),
  }).refine((s) => Boolean(s.connector) !== Boolean(s.spec), { message: 'set exactly one of connector or spec' }),
]);
export type SourceConfig = z.infer<typeof SourceConfig>;

// Result destinations (rule R12): where a pipeline's result may be written. Each kind
// other than `local` is off until `pipelines.writers` turns it on. Microsoft-cloud
// destinations sign in with the install's managed identity by default and write only
// into the licence's tenant (`pipelines.licenceTenantId`).
const AzureAuth = z.discriminatedUnion('type', [
  // The Container Apps / App Service identity, or the VM's; `clientId` picks a user-assigned one.
  z.object({ type: z.literal('managedIdentity'), clientId: z.string().min(1).optional() }),
  // AKS workload identity: AZURE_FEDERATED_TOKEN_FILE, AZURE_TENANT_ID and AZURE_CLIENT_ID.
  z.object({ type: z.literal('workloadIdentity') }),
  // The customer's app registration with a client secret (Power BI, Fabric, SharePoint).
  z.object({ type: z.literal('servicePrincipal'), tenantId: z.string().min(1), clientId: z.string().min(1), clientSecret: z.string().min(1) }),
]);
const DestName = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const SqlName = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
const HttpsOrigin = z
  .string()
  .url()
  .refine((u) => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(u), { message: 'must be an https:// URL (http only on 127.0.0.1 or localhost)' });
const Guid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'a GUID');

export const DestinationConfig = z.union([
  z.object({ kind: z.literal('local'), dir: z.string().optional() }),
  z.object({
    kind: z.literal('blob'),
    /** https://<account>.blob.core.windows.net (http://127.0.0.1:10000/devstoreaccount1 for Azurite). */
    accountUrl: z.string().url().refine((u) => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u), { message: 'must be https (http only on loopback, for an emulator)' }),
    container: z.string().regex(/^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$/),
    formats: z.array(z.enum(['parquet', 'csv'])).min(1).default(['parquet']),
    prefix: z.string().regex(/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/).default('results'),
    // An account key is for an emulator on loopback only; an install uses its managed identity.
    auth: z.union([AzureAuth, z.object({ type: z.literal('sharedKey'), account: z.string().min(1), key: z.string().min(1) })]).default({ type: 'managedIdentity' }),
  }),
  z.object({ kind: z.literal('excel'), dir: z.string().optional() }),
  z.object({
    kind: z.literal('sharepoint'),
    siteId: z.string().min(3),
    driveId: z.string().min(1).optional(),
    folder: z.string().min(1).default('Metrics'),
    auth: AzureAuth.default({ type: 'managedIdentity' }),
    graphUrl: HttpsOrigin.optional(),
  }),
  z.object({
    kind: z.literal('sql'),
    dialect: z.literal('postgres'),
    /** The write login's connection, never the read source's. */
    connection: z.string().min(1),
    schema: SqlName.optional(),
  }),
  z.object({
    kind: z.literal('sql'),
    dialect: z.enum(['sqlserver', 'fabric']),
    host: z.string().min(1).refine((h) => !/[\s/]/.test(h), { message: 'host is a name or address, without a scheme or path' }),
    port: z.number().int().min(1).max(65535).default(1433),
    database: z.string().min(1),
    auth: z.union([
      z.object({ type: z.literal('sql'), user: z.string().min(1), password: z.string() }),
      z.object({ type: z.literal('entraServicePrincipal'), tenantId: z.string().min(1), clientId: z.string().min(1), clientSecret: z.string().min(1) }),
      z.object({ type: z.literal('managedIdentity'), clientId: z.string().min(1).optional() }),
    ]),
    encrypt: z.boolean().default(true),
    trustServerCertificate: z.boolean().default(false),
    schema: SqlName.optional(),
  }),
  z.object({ kind: z.literal('powerbi'), workspaceId: Guid, datasetPrefix: z.string().max(100).optional(), auth: AzureAuth.default({ type: 'managedIdentity' }), apiUrl: HttpsOrigin.optional() }),
  z.object({
    kind: z.literal('fabric'),
    workspaceId: Guid,
    lakehouseId: Guid,
    folder: z.string().regex(/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/).optional(),
    tablePrefix: z.string().regex(/^[a-z0-9_]{0,20}$/).optional(),
    auth: AzureAuth.default({ type: 'managedIdentity' }),
    oneLakeUrl: HttpsOrigin.optional(),
    apiUrl: HttpsOrigin.optional(),
  }),
]);
export type DestinationConfig = z.infer<typeof DestinationConfig>;

const WRITER_KINDS = ['blob', 'excel', 'sql', 'powerbi', 'fabric', 'sharepoint'] as const;
const WRITERS_OFF = { blob: false, excel: false, sql: false, powerbi: false, fabric: false, sharepoint: false };

export const CollectorConfig = z.object({
  server: z
    .object({
      url: z.string().url(),
      token: z.string().optional(),
      pinSpki: z.array(z.string()).default([]),
    })
    .optional(),
  policy: Policy.default(Policy.parse({})),
  sources: z.array(SourceConfig).min(1),
  schedule: z.object({ snapshotEveryMinutes: z.number().int().min(5).default(1440) }).default({ snapshotEveryMinutes: 1440 }),
  tasks: z.object({ concurrency: z.number().int().min(1).max(8).default(2) }).default({ concurrency: 2 }),
  // Metric pipelines run here, in an in-memory DuckDB per run. Results (values) go only
  // to the destinations configured below; ledgers (counts) go wherever tasks go.
  pipelines: z
    .object({
      /** Where `pipeline run <slug>` looks for `<slug>.json`. */
      dir: z.string().optional(),
      /**
       * Workspace keys pinned here (offline tenant installs): `{kid, publicKey}`, or a bare
       * base64 Ed25519 key. A registered collector also fetches the workspace's keys.
       */
      trustedKeys: z
        .array(z.union([z.string().regex(/^[A-Za-z0-9+/]{43}=$/), z.object({ kid: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/) })]))
        .default([]),
      /** Fetch the workspace's pipeline keys from the control plane (when registered). */
      fetchKeys: z.boolean().default(true),
      /** Run unsigned pipelines (marked unverified). Off by default; the CLI's --allow-unsigned allows one run. */
      allowUnsigned: z.boolean().default(false),
      /** Caps each pipeline's own limits.maxMemoryMb. */
      memoryLimitMb: z.number().int().min(64).max(1_048_576).default(2048),
      threads: z.number().int().min(1).max(64).default(2),
      /** Spill to <state>/pipeline-tmp over the memory limit instead of failing the run. */
      spill: z.boolean().default(false),
      /** Result destinations by name. `local` (files under <state>/results) is always there. */
      destinations: z.record(DestName, DestinationConfig).default({}),
      /** Destination kinds turned on in this install; each is off until set to true. */
      writers: z.object(Object.fromEntries(WRITER_KINDS.map((k) => [k, z.boolean().default(false)])) as Record<(typeof WRITER_KINDS)[number], z.ZodDefault<z.ZodBoolean>>).default(WRITERS_OFF),
      /** The licence's Entra tenant id; Microsoft-cloud destinations write into this tenant only. */
      licenceTenantId: Guid.optional(),
    })
    .superRefine((p, ctx) => {
      for (const [name, d] of Object.entries(p.destinations)) {
        if (d.kind !== 'local' && !p.writers[d.kind]) ctx.addIssue({ code: 'custom', path: ['destinations', name], message: `${d.kind} destinations are off; set pipelines.writers.${d.kind}: true to use them` });
      }
    })
    .default({ trustedKeys: [], fetchKeys: true, allowUnsigned: false, memoryLimitMb: 2048, threads: 2, spill: false, destinations: {}, writers: WRITERS_OFF }),
});
export type CollectorConfig = z.infer<typeof CollectorConfig>;

export function interpolate(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
    const v = env[name];
    if (v === undefined) throw new ConfigError(`environment variable ${name} is not set`);
    return v;
  });
}

export class ConfigError extends Error {}

export async function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Promise<CollectorConfig> {
  const text = interpolate(await readFile(path, 'utf8'), env);
  const parsed = CollectorConfig.safeParse(parse(text));
  if (!parsed.success) throw new ConfigError(`invalid config ${path}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return parsed.data;
}
