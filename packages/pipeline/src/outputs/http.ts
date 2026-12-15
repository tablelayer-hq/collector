import { DestinationError } from './destination.ts';

// Calls to Microsoft REST APIs (Graph, Power BI, Fabric, OneLake) for the result
// writers: bearer token, JSON or bytes, retries on 429 and 5xx with Retry-After, and
// errors that name the call and the service's error code, never a request body.

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export interface CallOptions {
  method?: string;
  token: string;
  json?: unknown;
  body?: Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
  /** Statuses that count as success; 2xx unless set. */
  ok?: number[];
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** The service's error code from a JSON error body (`error.code`, `errorCode`), if any. */
async function errorCode(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: { code?: unknown }; errorCode?: unknown; code?: unknown };
    const code = j.error?.code ?? j.errorCode ?? j.code;
    return typeof code === 'string' ? ` ${code.slice(0, 80)}` : '';
  } catch {
    return '';
  }
}

export async function call(fetchImpl: typeof fetch, url: string, what: string, opts: CallOptions): Promise<Response> {
  const attempts = opts.maxAttempts ?? 4;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    const headers: Record<string, string> = { authorization: `Bearer ${opts.token}`, ...(opts.headers ?? {}) };
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (opts.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.json);
    } else if (opts.body) {
      headers['content-type'] = opts.contentType ?? 'application/octet-stream';
      body = opts.body as Uint8Array<ArrayBuffer>;
    }
    const signals = [AbortSignal.timeout(opts.timeoutMs ?? 60_000), ...(opts.signal ? [opts.signal] : [])];
    let res: Response;
    try {
      res = await fetchImpl(url, { method: opts.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.any(signals) });
    } catch (err) {
      if (err instanceof DestinationError || (err as Error).name === 'DestinationEgressError' || attempt >= attempts || opts.signal?.aborted) {
        throw new DestinationError('write_failed', `${what}: ${(err as Error).message}`);
      }
      await sleep(500 * 2 ** (attempt - 1));
      continue;
    }
    const ok = opts.ok ? opts.ok.includes(res.status) : res.status >= 200 && res.status < 300;
    if (ok) return res;
    if (RETRY_STATUS.has(res.status) && attempt < attempts) {
      const after = Number(res.headers.get('retry-after'));
      await res.body?.cancel();
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 500 * 2 ** (attempt - 1));
      continue;
    }
    throw new DestinationError('write_failed', `${what}: the service answered ${res.status}${await errorCode(res)}`);
  }
}
