import { randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { PIPELINE_RESULT_SCHEMA, PIPELINE_RUN_SCHEMA, type PipelineRunLedger, type PipelineRunResult } from '@ctx/protocol';
import type { TokenCredential } from '../../src/outputs/azure/index.ts';

// Shared fixtures for the result writers: a result with a canary value in it, its
// ledger, Entra-shaped tokens for a tenant, and a fake HTTP service that records calls.

export const TENANT = '11111111-2222-3333-4444-555555555555';
export const OTHER_TENANT = '99999999-8888-7777-6666-555555555555';
/** A value planted in the result: it may appear only in bodies sent to the destination's own origin. */
export const CANARY = 'canary-7f3a91-row-value';
export const PIPELINE = { id: 'pl:support_load', version: 3 };

/** An unsigned JWT with the claims a writer reads. */
export function fakeToken(tid: string, aud = 'https://storage.azure.com/'): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ tid, aud, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
}

/** A credential that hands out tokens for one tenant and counts the requests. */
export function tenantCredential(tid: string): TokenCredential & { resources: string[] } {
  const resources: string[] = [];
  return {
    kind: 'static',
    resources,
    async getToken(resource: string) {
      resources.push(resource);
      return fakeToken(tid, resource);
    },
  };
}

export function sampleResult(run = `plr_${Date.now().toString(36)}${randomBytes(6).toString('hex')}`): PipelineRunResult {
  return {
    schema: PIPELINE_RESULT_SCHEMA,
    run,
    pipeline: `${PIPELINE.id}@${PIPELINE.version}`,
    format: 'table',
    columns: [
      { name: 'tier', type: 'VARCHAR', label: 'Usage tier' },
      { name: 'tickets', type: 'BIGINT', label: 'Tickets' },
      { name: 'per_account', type: 'DOUBLE' },
      { name: 'revenue', type: 'DECIMAL(18,2)', label: 'Revenue' },
      { name: 'active', type: 'BOOLEAN' },
      { name: 'day', type: 'DATE' },
      { name: 'updated_at', type: 'TIMESTAMP WITH TIME ZONE' },
    ],
    rows: [
      ['free', 120, 1.5, '1200.50', true, '2026-12-01', '2026-12-01T10:00:00.000Z'],
      ['pro', 40, 0.25, '98000.00', false, '2026-12-02', '2026-12-02T11:30:00.000Z'],
      [CANARY, 1, null, null, null, null, null],
      ['=HYPERLINK("http://x")', 0, 0, '0.00', true, '2026-12-03', '2026-12-03T00:00:00.000Z'],
    ],
  };
}

export function sampleLedger(result: PipelineRunResult): PipelineRunLedger {
  return {
    schema: PIPELINE_RUN_SCHEMA,
    run: result.run,
    pipeline: `${PIPELINE.id}@${PIPELINE.version}`,
    pipelineHash: `sha256:${'a'.repeat(64)}`,
    executor: 'verified-runner',
    signed: true,
    status: 'ok',
    startedAt: '2026-12-15T10:00:00.000Z',
    finishedAt: '2026-12-15T10:00:02.000Z',
    warnings: 0,
    steps: {},
    result: { rows: result.rows.length, columns: result.columns.length },
  };
}

export const ctx = () => ({ pipeline: PIPELINE, signal: new AbortController().signal });

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: Buffer;
}

/** A fake HTTP service: `handler` answers each call; every call is kept, body included. */
export function fakeService(handler: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = init.body === undefined || init.body === null ? Buffer.alloc(0) : typeof init.body === 'string' || init.body instanceof URLSearchParams ? Buffer.from(String(init.body)) : Buffer.from(init.body as Uint8Array);
    const call = { method: init.method ?? 'GET', url, headers: new Headers(init.headers), body };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const noSleep = async () => undefined;

/** The archive's entries by name, read through the central directory. */
export function unzip(bytes: Uint8Array): Map<string, string> {
  const buf = Buffer.from(bytes);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.set(name, inflateRawSync(buf.subarray(dataAt, dataAt + size)).toString('utf8'));
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

