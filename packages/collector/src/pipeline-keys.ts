import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { PipelineKey, PipelineKeysResponse, type TrustedPipelineKey } from '@ctx/protocol';
import type { Transport } from './transport.ts';

// The workspace keys a collector trusts to sign pipelines: keys pinned in
// collector.yaml (offline tenant installs), plus the workspace's list from the control
// plane, fetched over the collector's own signed requests and cached in the state
// directory. A pipeline names its key (`kid`); a kid the cache does not know triggers
// one refresh, so a rotated key is picked up without waiting for the cache to age.

const Cache = z.object({ fetchedAt: z.string().datetime(), keys: z.array(PipelineKey) });

export type PinnedKey = string | { kid: string; publicKey: string };

export interface PipelineKeyStoreOptions {
  stateDir: string;
  pinned: readonly PinnedKey[];
  /** Fetches the workspace's keys; absent when the collector is not registered (offline). */
  fetch?: (() => Promise<PipelineKey[]>) | undefined;
  /** How long the cached list is used before it is fetched again. */
  maxAgeMs?: number;
  now?: () => number;
}

export class PipelineKeyStore {
  private readonly opts: PipelineKeyStoreOptions;
  private cached: z.infer<typeof Cache> | null | undefined;

  constructor(opts: PipelineKeyStoreOptions) {
    this.opts = opts;
  }

  private get path(): string {
    return join(this.opts.stateDir, 'pipeline-keys.json');
  }

  private async load(): Promise<z.infer<typeof Cache> | null> {
    if (this.cached !== undefined) return this.cached;
    try {
      this.cached = Cache.parse(JSON.parse(await readFile(this.path, 'utf8')));
    } catch {
      this.cached = null;
    }
    return this.cached;
  }

  /** Fetches the workspace's list and caches it; keeps the old cache when the fetch fails. */
  async refresh(): Promise<boolean> {
    if (!this.opts.fetch) return false;
    let keys: PipelineKey[];
    try {
      keys = await this.opts.fetch();
    } catch (err) {
      console.error(`pipeline keys: refresh failed (${(err as Error).message}); using the cached list`);
      return false;
    }
    this.cached = { fetchedAt: new Date(this.now()).toISOString(), keys };
    await writeFile(`${this.path}.tmp`, JSON.stringify(this.cached, null, 2), { mode: 0o600 });
    await rename(`${this.path}.tmp`, this.path);
    return true;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * The keys to verify a pipeline with: pinned keys first, then the workspace's list,
   * refreshed when it is stale or does not know the pipeline's kid.
   */
  async keysFor(pipeline: { kid?: string | undefined } | null): Promise<TrustedPipelineKey[]> {
    let cache = await this.load();
    const stale = !cache || this.now() - Date.parse(cache.fetchedAt) > (this.opts.maxAgeMs ?? 3_600_000);
    const kid = pipeline?.kid;
    const known = (c: typeof cache) => Boolean(kid && (c?.keys.some((k) => k.kid === kid) || this.opts.pinned.some((p) => typeof p !== 'string' && p.kid === kid)));
    if (stale || (kid && !known(cache))) {
      await this.refresh();
      cache = await this.load();
    }
    return [...this.opts.pinned, ...(cache?.keys ?? [])];
  }
}

/** Fetches the keys over the collector's transport (signed, logged, one host). */
export function fetchPipelineKeys(transport: Transport): () => Promise<PipelineKey[]> {
  return async () => PipelineKeysResponse.parse((await transport.send('pipeline_keys', 'GET', '/v1/collector/pipeline-keys', null)).json).keys;
}
