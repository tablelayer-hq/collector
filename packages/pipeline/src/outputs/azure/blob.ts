import { createHash } from 'node:crypto';
import { STORAGE_RESOURCE, type TokenCredential } from './credential.ts';
import { sharedKeyAuthorization, type SharedKey } from './shared-key.ts';

// A thin Azure Blob client over the REST API, the same as the platform's payload store
// uses: put, get, delete, list, container check. It uses `fetch`, so the destination's
// origin guard covers it, and it keeps the image free of the SDK's dependency tree.
// Results are aggregates of a few MB at most, so every upload is a single Put Blob.

export const BLOB_API_VERSION = '2024-11-04';

export class BlobError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, code: string | null, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'BlobError';
    this.status = status;
    this.code = code;
  }
}

export type BlobAuth = { kind: 'token'; credential: TokenCredential } | { kind: 'shared_key'; key: SharedKey };

export interface BlobContainerOptions {
  /** Account endpoint: https://<account>.blob.core.windows.net, or http://127.0.0.1:10000/devstoreaccount1 for Azurite. */
  accountUrl: string;
  container: string;
  auth: BlobAuth;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Attempts for a request that failed on the network or with 408/429/5xx. */
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
}

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export class BlobContainer {
  private readonly opts: Required<Omit<BlobContainerOptions, 'fetchImpl'>> & { fetchImpl: typeof fetch };
  constructor(opts: BlobContainerOptions) {
    if (!/^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$/.test(opts.container)) throw new Error(`blob container name ${opts.container} is not valid (3-63 lowercase letters, digits and single hyphens)`);
    this.opts = { timeoutMs: 30_000, maxAttempts: 3, fetchImpl: (...a) => fetch(...a), ...opts, accountUrl: opts.accountUrl.replace(/\/+$/, '') };
  }

  get host(): string {
    return new URL(this.opts.accountUrl).host;
  }

  get name(): string {
    return this.opts.container;
  }

  private url(blob?: string, query: Record<string, string> = {}): URL {
    const path = blob === undefined ? '' : `/${blob.split('/').map(encodeURIComponent).join('/')}`;
    const url = new URL(`${this.opts.accountUrl}/${this.opts.container}${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    return url;
  }

  private async send(method: string, url: URL, init: { headers?: Record<string, string>; body?: Uint8Array } = {}): Promise<Response> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.opts.maxAttempts; attempt++) {
      const headers: Record<string, string> = { 'x-ms-version': BLOB_API_VERSION, 'x-ms-date': new Date().toUTCString(), ...(init.headers ?? {}) };
      if (this.opts.auth.kind === 'token') headers['authorization'] = `Bearer ${await this.opts.auth.credential.getToken(STORAGE_RESOURCE)}`;
      // Content-Length is signed but not sent: fetch sets it from the body, and an undici
      // dispatcher refuses a caller-set one.
      else headers['authorization'] = sharedKeyAuthorization(this.opts.auth.key, method, url, init.body ? { ...headers, 'content-length': String(init.body.byteLength) } : headers);
      try {
        const res = await this.opts.fetchImpl(url, { method, headers, ...(init.body ? { body: init.body as Uint8Array<ArrayBuffer> } : {}), signal: AbortSignal.timeout(this.opts.timeoutMs) });
        if (!RETRY_STATUS.has(res.status) || attempt === this.opts.maxAttempts) return res;
        await res.body?.cancel();
        lastErr = new BlobError(res.status, res.headers.get('x-ms-error-code'), `blob service answered ${res.status}`);
      } catch (err) {
        lastErr = err;
        if (attempt === this.opts.maxAttempts) break;
      }
      await new Promise((r) => setTimeout(r, 200 * 2 ** (attempt - 1)));
    }
    throw lastErr instanceof BlobError ? lastErr : new BlobError(0, null, `blob service cannot be reached: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`, { cause: lastErr });
  }

  private async fail(res: Response, what: string): Promise<never> {
    const code = res.headers.get('x-ms-error-code');
    await res.body?.cancel();
    throw new BlobError(res.status, code, `${what}: blob service answered ${res.status}${code ? ` ${code}` : ''}`);
  }

  /** Uploads one block blob; the service checks the body against its MD5, so a body changed in transit is refused. */
  async put(blob: string, body: Uint8Array, opts: { contentType?: string; metadata?: Record<string, string> } = {}): Promise<void> {
    const headers: Record<string, string> = {
      'x-ms-blob-type': 'BlockBlob',
      'content-type': opts.contentType ?? 'application/octet-stream',
      'content-md5': createHash('md5').update(body).digest('base64'),
    };
    for (const [k, v] of Object.entries(opts.metadata ?? {})) headers[`x-ms-meta-${k}`] = v;
    const res = await this.send('PUT', this.url(blob), { headers, body });
    if (res.status !== 201) await this.fail(res, `could not store ${blob}`);
    await res.body?.cancel();
  }

  /** The blob's bytes, or null when it does not exist. */
  async get(blob: string): Promise<Uint8Array | null> {
    const res = await this.send('GET', this.url(blob));
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status !== 200) await this.fail(res, `could not read ${blob}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Deletes one blob; true when it existed. */
  async delete(blob: string): Promise<boolean> {
    const res = await this.send('DELETE', this.url(blob));
    await res.body?.cancel();
    if (res.status === 404) return false;
    if (res.status !== 202) await this.fail(res, `could not delete ${blob}`);
    return true;
  }

  /** Every blob name under a prefix, page by page. */
  async *list(prefix: string): AsyncGenerator<string[]> {
    let marker = '';
    for (;;) {
      const res = await this.send('GET', this.url(undefined, { restype: 'container', comp: 'list', prefix, maxresults: '1000', ...(marker ? { marker } : {}) }));
      if (res.status !== 200) await this.fail(res, `could not list ${prefix}`);
      const xml = await res.text();
      const names = [...xml.matchAll(/<Blob>\s*<Name>([^<]*)<\/Name>/g)].map((m) => unescapeXml(m[1]!));
      if (names.length) yield names;
      marker = unescapeXml(/<NextMarker>([^<]*)<\/NextMarker>/.exec(xml)?.[1] ?? '');
      if (!marker) return;
    }
  }

  /** Throws a clear error when the container cannot be used with these credentials. */
  async check(): Promise<void> {
    let res: Response;
    try {
      res = await this.send('GET', this.url(undefined, { restype: 'container' }));
    } catch (err) {
      throw new Error(`blob container ${this.opts.container} cannot be reached (${err instanceof Error ? err.message : String(err)})`, { cause: err });
    }
    await res.body?.cancel();
    if (res.status === 200) return;
    const why = res.status === 404 ? 'does not exist' : res.status === 403 || res.status === 401 ? 'is not accessible with these credentials' : `answered ${res.status}`;
    throw new BlobError(res.status, res.headers.get('x-ms-error-code'), `blob container ${this.opts.container} ${why}`);
  }

  /** Creates the container when it is missing (development and the compose tenant profile; an install creates it in Bicep). */
  async ensure(): Promise<void> {
    const res = await this.send('PUT', this.url(undefined, { restype: 'container' }));
    await res.body?.cancel();
    if (res.status !== 201 && res.status !== 409) await this.fail(res, `could not create container ${this.opts.container}`);
  }
}

const unescapeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
