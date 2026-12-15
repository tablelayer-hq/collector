import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EffectivePolicy, validatePart } from '@ctx/policy';
import { PIPELINE_RESULT_SCHEMA, PIPELINE_RUN_SCHEMA, PipelineRunLedger, sha256Hex, signRequest } from '@ctx/protocol';
import { decodePart } from './payload.ts';

// The single choke point for egress. Every outbound request goes
// through send(): re-validate the body, hash it, append to the egress log and
// fsync, and only then send. If the log append fails, nothing is sent.

export type EgressKind = 'register' | 'config' | 'manifest' | 'part' | 'complete' | 'tasks' | 'task_result' | 'heartbeat' | 'egress_records' | 'pipeline_keys';

export interface EgressEntry {
  ts: string;
  method: string;
  path: string;
  sha256: string;
  bytes: number;
  kind: EgressKind;
  ref?: string;
  dryRun?: true;
}

/** A connection the collector opens to one of its own sources: where, never what. */
export interface SourceEgressEntry {
  ts: string;
  kind: 'source';
  source: string;
  sourceKind: string;
  host: string;
  port: number | null;
}

/**
 * The log entries the server's own egress record mirrors: requests actually sent. Source
 * entries stay local and dry runs send nothing. A log written before source entries
 * existed is all requests, so it verifies the same way.
 */
export function serverBoundEntries(text: string): EgressEntry[] {
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as EgressEntry | SourceEgressEntry)
    .filter((e): e is EgressEntry => e.kind !== 'source' && !(e as EgressEntry).dryRun);
}

export class EgressLog {
  readonly path: string;
  constructor(stateDir: string) {
    this.path = join(stateDir, 'egress.log');
  }

  async append(entry: EgressEntry | SourceEgressEntry): Promise<void> {
    const handle = await open(this.path, 'a', 0o600);
    try {
      await handle.write(`${JSON.stringify(entry)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

export class PolicyViolationError extends Error {
  readonly violations: unknown[];
  constructor(violations: unknown[]) {
    super(`payload refused locally: ${violations.length} policy violation(s)`);
    this.violations = violations;
  }
}

export class ServerError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;
  /** Seconds from a Retry-After header, when the server sent one. */
  readonly retryAfter: number;
  constructor(status: number, code: string, body: unknown, retryAfter = NaN) {
    super(`server responded ${status} ${code}`);
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

export interface Transport {
  send(kind: EgressKind, method: string, path: string, body: Uint8Array | null, opts?: { ref?: string; contentType?: string }): Promise<{ status: number; json: unknown }>;
}

/**
 * A pipeline result (metric values) aimed at a host that is not one of this install's
 * result destinations (rule R12: results stay in the customer's perimeter).
 */
export class ResultEgressError extends Error {}

interface Guard {
  policy: EffectivePolicy;
  /** Origins of configured result destinations; the control plane is never one. */
  resultOrigins?: readonly string[];
}

const RESULT_MARKER = Buffer.from(PIPELINE_RESULT_SCHEMA);

function guardBody(kind: EgressKind, body: Uint8Array | null, guard: Guard, origin: string | null): void {
  if (!body) return;
  if (kind === 'part') {
    const part = decodePart(body);
    const violations = validatePart(part, guard.policy);
    if (violations.length > 0) throw new PolicyViolationError(violations);
    if (JSON.stringify(part).includes(PIPELINE_RESULT_SCHEMA)) throw new ResultEgressError('refusing to send a pipeline result to the control plane');
  }
  // Results carry their schema id; no body that does may leave for a host outside the
  // local destinations, whatever its kind.
  if (Buffer.from(body).includes(RESULT_MARKER) && !(origin && guard.resultOrigins?.includes(origin))) {
    throw new ResultEgressError(`refusing to send a pipeline result to ${origin ?? 'a non-local host'}; results go only to local destinations`);
  }
  // A pipeline task result must be a ledger and nothing more: counts and guard outcomes.
  if (kind === 'task_result') {
    const result = (JSON.parse(Buffer.from(body).toString('utf8')) as { result?: { schema?: unknown } }).result;
    if (result?.schema === PIPELINE_RUN_SCHEMA && !PipelineRunLedger.safeParse(result).success) throw new ResultEgressError('refusing a pipeline ledger that does not match its schema');
  }
}

export interface HttpTransportOptions {
  baseUrl: string;
  token: string;
  privateKeyPem: string;
  egress: EgressLog;
  guard: Guard;
  fetchImpl?: typeof fetch;
  /** Per attempt, headers and body included. Above the server's own storage timeout. */
  timeoutMs?: number;
  /** Extra attempts after a timeout, network error, 5xx or 429. */
  retries?: number;
  /** Tests: replaces the wait between attempts. */
  sleep?: (ms: number) => Promise<void>;
}

// fetch reports network failures as TypeError; a refused redirect or a local log failure is not transient.
const isTransient = (err: unknown) => (err instanceof ServerError ? err.status >= 500 || err.status === 429 : err instanceof TypeError);

export class HttpTransport implements Transport {
  private readonly opts: HttpTransportOptions;
  private readonly origin: string;
  private lastStamp = 0;

  constructor(opts: HttpTransportOptions) {
    this.opts = opts;
    this.origin = new URL(opts.baseUrl).origin;
  }

  setGuard(guard: Guard): void {
    this.opts.guard = guard;
  }

  /**
   * Every request the collector makes is safe to repeat (ingest, parts and completion are
   * keyed by content; results overwrite), so transient failures are retried with backoff.
   * Each attempt is signed afresh and logged as its own egress entry.
   */
  async send(kind: EgressKind, method: string, path: string, body: Uint8Array | null, extra: { ref?: string; contentType?: string } = {}) {
    const url = new URL(path, this.opts.baseUrl);
    if (url.origin !== this.origin) throw new Error('refusing request to a different host');
    guardBody(kind, body, this.opts.guard, url.origin);
    const retries = this.opts.retries ?? 3;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.attempt(kind, method, url, body, extra);
      } catch (err) {
        if (attempt >= retries || !isTransient(err)) throw err;
        const after = err instanceof ServerError ? err.retryAfter : NaN;
        await sleep(Number.isFinite(after) ? Math.min(after, 60) * 1000 : Math.min(30_000, 2000 * 2 ** attempt));
      }
    }
  }

  private async attempt(kind: EgressKind, method: string, url: URL, body: Uint8Array | null, extra: { ref?: string; contentType?: string }) {
    const bytes = body ?? new Uint8Array();
    const pathWithQuery = url.pathname + url.search;
    // Bodyless requests are logged with the hash of the empty body plus the query string.
    await this.opts.egress.append({
      ts: new Date().toISOString(),
      method,
      path: pathWithQuery,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
      kind,
      ...(extra.ref ? { ref: extra.ref } : {}),
    });
    // Strictly increasing, so a quick retry never reuses a signature the server would take for a replay.
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    const timestamp = new Date(this.lastStamp).toISOString();
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.opts.token}`,
      'ctx-timestamp': timestamp,
      'ctx-signature': signRequest(method, pathWithQuery, timestamp, bytes, this.opts.privateKeyPem),
    };
    if (body) headers['content-type'] = extra.contentType ?? 'application/json';
    const timeoutMs = this.opts.timeoutMs ?? 60_000;
    let res: Response;
    let text: string;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(url, { method, headers, ...(body ? { body: Buffer.from(body) } : {}), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      if (res.status >= 300 && res.status < 400) throw new Error('refusing redirect');
      text = await res.text();
    } catch (err) {
      // A hung server is treated like a 5xx: retried here, backed off by the daemon.
      if ((err as Error).name === 'TimeoutError') throw new ServerError(504, 'timeout', { message: `no response within ${timeoutMs / 1000} s` });
      throw err;
    }
    const json = text ? (JSON.parse(text) as unknown) : null;
    if (res.status >= 400) throw new ServerError(res.status, (json as { code?: string } | null)?.code ?? 'error', json, Number(res.headers.get('retry-after') ?? NaN));
    return { status: res.status, json };
  }
}

/** Dry run: writes the exact bytes that would be sent, plus readable copies. */
export class FileTransport implements Transport {
  private readonly dir: string;
  private readonly egress: EgressLog;
  private readonly guard: Guard;
  private readonly readable = new Map<string, string>();

  constructor(dir: string, egress: EgressLog, guard: Guard) {
    this.dir = dir;
    this.egress = egress;
    this.guard = guard;
  }

  addReadableCopy(name: string, json: string): void {
    this.readable.set(name, json);
  }

  async send(kind: EgressKind, method: string, path: string, body: Uint8Array | null, extra: { ref?: string } = {}) {
    guardBody(kind, body, this.guard, null);
    const bytes = body ?? new Uint8Array();
    await this.egress.append({ ts: new Date().toISOString(), method, path, sha256: sha256Hex(bytes), bytes: bytes.byteLength, kind, ...(extra.ref ? { ref: extra.ref } : {}), dryRun: true });
    await mkdir(this.dir, { recursive: true });
    const name = extra.ref ?? kind;
    await writeFile(join(this.dir, kind === 'part' ? `${name}.json.zst` : `${name}.json`), bytes);
    const copy = this.readable.get(name);
    if (copy) await writeFile(join(this.dir, `${name}.readable.json`), JSON.stringify(JSON.parse(copy), null, 2));
    return { status: 200, json: { ingestId: 'dry-run', needParts: [] } };
  }
}
