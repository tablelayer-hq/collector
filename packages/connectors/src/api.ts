import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { ConnectorRuntime, getConnector, propertyName, type ConnectionContext, type ConnectorDefinition, type Credentials, type MappedRecord, type OAuthClient, type ParsedStreamSpec } from '@ctx/connector-kit';
import { inferFields } from './api-infer.ts';
import { getExtraConnector } from '@ctx/connector-specs';
import type { Connector, ExtractOptions, JoinEvidence, JoinEvidenceInput, RawDataset, RawSource, TestReport } from './types.ts';

// API connector: any HTTP API described by a connector spec (a built-in one by id,
// or a spec file for a custom API). Credentials come from the collector's
// environment and never leave it. The collector reads a bounded sample of each
// stream to describe it; records stay in memory and reach the payload only through
// the redactor, like database values. Reading the sample is the API's catalog, so
// value lists are computed whenever scanning is allowed; the policy level decides
// what of them leaves.

export interface ApiSourceConfig {
  /** Built-in connector id (`stripe`), or omitted with `spec`. */
  connector?: string;
  /** Path to a custom connector spec (JSON or YAML). */
  spec?: string;
  /** Replaces the spec's base URL (and per-auth base URLs): a vendor sandbox, a proxy, or a local stand-in. */
  baseUrl?: string;
  config?: Record<string, unknown>;
  auth: Credentials;
  /** The customer's own OAuth app: tokens are loaded from and refreshed into the collector's store. */
  oauth?: { client: OAuthClient; load(): Promise<Credentials | null>; save(credentials: Credentials): Promise<void>; signIn: string };
  streams?: string[];
  /** Records read per stream to infer fields and statistics. */
  sampleRecords?: number;
  /** Allow private hosts, for internal APIs. Default: public HTTPS hosts only. */
  allowPrivateHosts?: boolean;
  fetch?: typeof fetch;
}

export const API_SAMPLE_DEFAULT = 200;
const API_SAMPLE_MAX = 1000;

export async function loadApiDefinition(source: Pick<ApiSourceConfig, 'connector' | 'spec' | 'baseUrl'>): Promise<ConnectorDefinition> {
  let def: ConnectorDefinition;
  if (source.spec) {
    const text = await readFile(source.spec, 'utf8');
    def = { spec: source.spec.endsWith('.json') ? JSON.parse(text) : parse(text) } as ConnectorDefinition;
  } else {
    const builtin = source.connector ? (getExtraConnector(source.connector) ?? getConnector(source.connector)) : undefined;
    if (!builtin) throw new Error(`unknown connector "${source.connector ?? ''}"; set connector to a built-in id or spec to a spec file`);
    def = builtin;
  }
  return source.baseUrl ? withBaseUrl(def, source.baseUrl) : def;
}

/** The same connector (streams, hooks) against another host. */
export function withBaseUrl(def: ConnectorDefinition, baseUrl: string): ConnectorDefinition {
  const auth = def.spec.auth.map((a) => {
    if (!('baseUrl' in a)) return a;
    const { baseUrl: _ignored, ...rest } = a;
    return rest as typeof a;
  });
  return { ...def, spec: { ...def.spec, baseUrl: baseUrl.replace(/\/+$/, ''), auth } };
}

export class ApiConnector implements Connector {
  readonly kind = 'api' as const;
  readonly dialect = null;
  private readonly runtime: ConnectorRuntime;
  private definition: ConnectorDefinition | null = null;
  private readonly source: ApiSourceConfig;

  constructor(source: ApiSourceConfig) {
    this.source = source;
    this.runtime = new ConnectorRuntime({
      ...(source.fetch ? { fetch: source.fetch } : {}),
      egress: () => (source.allowPrivateHosts ? 'any' : 'public-only'),
    });
  }

  private async def(): Promise<ConnectorDefinition> {
    this.definition ??= await loadApiDefinition(this.source);
    return this.definition;
  }

  private credentials: Credentials | null = null;

  private async connection(): Promise<ConnectionContext> {
    const oauth = this.source.oauth;
    if (!oauth) return { config: this.source.config ?? {}, credentials: this.source.auth };
    this.credentials ??= await oauth.load();
    if (!this.credentials) throw Object.assign(new Error(`not signed in; run ${oauth.signIn}`), { status: 401 });
    return {
      config: this.source.config ?? {},
      credentials: this.credentials,
      oauthClient: oauth.client,
      onCredentials: async (c) => {
        this.credentials = c;
        await oauth.save(c);
      },
    };
  }

  private namespace(def: ConnectorDefinition): string[] {
    return [def.spec.id];
  }

  private async streamNames(def: ConnectorDefinition): Promise<string[]> {
    const all = await this.runtime.streams(def, await this.connection());
    const names = this.source.streams?.length ? this.source.streams : Object.keys(all).filter((n) => !all[n]!.optional);
    const unknown = names.filter((n) => !all[n]);
    if (unknown.length) throw new Error(`unknown streams for ${def.spec.id}: ${unknown.join(', ')}`);
    return names;
  }

  private async sample(def: ConnectorDefinition, stream: string, max: number): Promise<MappedRecord[]> {
    const out: MappedRecord[] = [];
    for await (const batch of this.runtime.read(def, await this.connection(), stream, {}, { full: true, maxRecords: max })) {
      out.push(...batch.records.filter((r) => !r.deleted));
      if (out.length >= max) break;
    }
    return out.slice(0, max);
  }

  /** A bounded sample of one stream's mapped records; records stay in the collector. */
  async sampleStream(stream: string, max: number): Promise<MappedRecord[]> {
    const def = await this.def();
    const all = await this.runtime.streams(def, await this.connection());
    if (!all[stream]) throw Object.assign(new Error(`unknown stream ${stream}`), { code: 'unknown_object' });
    return this.sample(def, stream, Math.min(max, API_SAMPLE_MAX));
  }

  /**
   * Reads a whole stream for a pipeline `fetch` step, page by page, with each
   * provider record kept as mapped. A read that stops early (rate limit, page cap,
   * network) throws: a partial stream is never returned as complete.
   */
  async *readRaw(stream: string, options: { signal?: AbortSignal } = {}): AsyncIterable<{ records: Array<{ raw: unknown; deleted: boolean }> }> {
    const def = await this.def();
    const all = await this.runtime.streams(def, await this.connection());
    if (!all[stream]) throw Object.assign(new Error(`unknown stream ${stream}`), { code: 'unknown_object' });
    for await (const batch of this.runtime.read(def, await this.connection(), stream, {}, { full: true, raw: true, ...(options.signal ? { signal: options.signal } : {}) })) {
      yield { records: batch.records.map((r) => ({ raw: r.raw, deleted: r.deleted === true })) };
    }
  }

  async test(): Promise<TestReport> {
    try {
      const def = await this.def();
      await this.runtime.test(def, await this.connection());
      return { connected: true, features: { catalog: true, scan: true, usage: false, explain: false }, missingGrants: [] };
    } catch (e) {
      const status = (e as { status?: number }).status;
      const errorClass = status === 401 || status === 403 ? 'permission' : 'connection';
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass };
    }
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const def = await this.def();
    const ns = this.namespace(def);
    const starts = (path: string[], p: string[]) => p.every((seg, i) => path[i] === seg);
    const keep = (path: string[]) => !(options.exclude ?? []).some((p) => starts(path, p)) && (!options.include?.length || options.include.some((p) => starts(path, p)));
    const streams = await this.runtime.streams(def, await this.connection());
    const max = Math.min(this.source.sampleRecords ?? API_SAMPLE_DEFAULT, API_SAMPLE_MAX);
    const datasets: RawDataset[] = [];
    const failed: string[][] = [];
    for (const name of await this.streamNames(def)) {
      if (!keep([...ns, name])) continue;
      try {
        const records = await this.sample(def, name, max);
        datasets.push(this.describe(ns, name, streams[name]!, records, options.scanAllowed));
      } catch {
        failed.push([...ns, name]);
      }
    }
    return {
      namespaces: [{ path: ns, comment: def.spec.description ?? null }],
      datasets,
      lineage: [],
      usage: [],
      artifacts: [],
      failedNamespaces: failed,
    };
  }

  /** Turn sampled records into a dataset: id as primary key, relations as foreign keys. */
  private describe(ns: string[], name: string, stream: ParsedStreamSpec, records: MappedRecord[], withValues: boolean): RawDataset {
    const { fields } = inferFields(records.map(rowOf), withValues);
    const foreign = (stream.relations ?? [])
      .filter((r) => r.direction !== 'in')
      .map((r) => ({ fields: [r.field ? propertyName(r.field) : relationField(r.type)], refNamespace: ns, ref: r.target, refFields: ['id'] }));
    return {
      namespace: ns,
      name,
      kind: 'other',
      rowCount: null,
      rowCountQuality: null,
      comment: stream.description ?? null,
      freshnessAt: null,
      keys: { primary: ['id'], unique: [], foreign },
      fields,
    };
  }

  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const def = await this.def();
    const size = Math.min(input.sampleSize, API_SAMPLE_MAX);
    const values = async (stream: string, fields: string[]) =>
      (await this.sample(def, stream, size)).map((r) => {
        const row = rowOf(r);
        return fields.map((f) => row[f]);
      });
    const left = (await values(input.left.dataset.name, input.left.fields)).filter((v) => v.every((x) => x !== null && x !== undefined));
    const right = await values(input.right.dataset.name, input.right.fields);
    const key = (v: unknown[]) => JSON.stringify(v.map(String));
    const rightKeys = right.map(key);
    const rightSet = new Set(rightKeys);
    const matched = left.filter((v) => rightSet.has(key(v))).length;
    return {
      containment: left.length ? matched / left.length : 0,
      sampleSize: left.length,
      matched,
      targetUniqueness: rightKeys.length ? rightSet.size / rightKeys.length : 0,
      quality: 'sampled',
    };
  }

  grantsScript(): string {
    return '# API sources need a read-only token or OAuth scope; see the connector docs.';
  }

  async close(): Promise<void> {}
}

/** A sampled record as a row: the provider id as `id`, path relations as `<type>_id`. */
function rowOf(r: MappedRecord): Record<string, unknown> {
  const { external_id: _, ...properties } = r.properties;
  const row: Record<string, unknown> = { id: r.externalId, ...properties };
  for (const l of r.links) if (l.direction === 'out') row[relationField(l.type)] = l.externalIds[0] ?? null;
  return row;
}

export function relationField(type: string): string {
  return `${type.toLowerCase()}_id`;
}
