import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Policy, generateKeyPair, sha256Hex, verifyRequest } from '@ctx/protocol';
import { EffectivePolicy } from '@ctx/policy';
import { EgressLog, HttpTransport, PolicyViolationError, buildSnapshot, serverBoundEntries } from '../src/index.ts';

// I2: only payloads that pass the policy leave, and every body is in the egress log
// (hashed and fsynced) before it is sent.

const keys = generateKeyPair();

function recorder() {
  const sent: Array<{ url: string; body: Buffer; headers: Record<string, string> }> = [];
  const f = (async (url: URL, init: RequestInit) => {
    sent.push({ url: String(url), body: Buffer.from((init.body as Buffer | undefined) ?? Buffer.alloc(0)), headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, sent };
}

function snapshot(policy: EffectivePolicy) {
  return buildSnapshot(
    {
      namespaces: [{ path: ['db', 's'], comment: null }],
      datasets: [{ namespace: ['db', 's'], name: 't', kind: 'table', rowCount: 10, rowCountQuality: 'exact', comment: null, freshnessAt: null, keys: { primary: [], unique: [], foreign: [] }, fields: [{ name: 'status', ordinal: 1, nativeType: 'text', logicalType: 'string', nullable: false, comment: null, stats: { nullFraction: 0, distinctCount: 2, avgLength: 5, quality: 'exact' }, topValues: [{ v: 'open', n: 5 }, { v: 'done', n: 5 }] }] }],
      lineage: [], usage: [], artifacts: [], failedNamespaces: [],
    },
    policy,
    { source: 'wh', sourceKind: 'postgres', takenAt: '2026-12-01T00:00:00.000Z', collector: { id: 'col', version: '0.1.0' }, policyVersion: 1, localPolicyHash: 'sha256:00', privateKeyPem: keys.privateKeyPem },
  );
}

describe('transport choke point', () => {
  it('logs every body before sending, with the hash of the exact bytes and a valid signature', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egress-'));
    const { f, sent } = recorder();
    const policy = new EffectivePolicy(Policy.parse({ level: 'L2' }));
    const t = new HttpTransport({ baseUrl: 'http://api.test', token: 'cxc_x', privateKeyPem: keys.privateKeyPem, egress: new EgressLog(dir), guard: { policy }, fetchImpl: f });
    const snap = snapshot(policy);
    await t.send('part', 'PUT', '/v1/ingest/snapshots/i/parts/0', snap.parts[0]!.body);
    await t.send('tasks', 'GET', '/v1/collector/tasks?wait=0', null);
    const log = (await readFile(join(dir, 'egress.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(log.map((e: { sha256: string }) => e.sha256)).toEqual(sent.map((r) => sha256Hex(r.body)));
    expect(log[1].path).toBe('/v1/collector/tasks?wait=0');
    const h = sent[0]!.headers;
    expect(verifyRequest('PUT', '/v1/ingest/snapshots/i/parts/0', h['ctx-timestamp']!, sent[0]!.body, h['ctx-signature']!, keys.publicKey)).toBe(true);
  });

  it('refuses a policy-violating part and sends nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egress-'));
    const { f, sent } = recorder();
    const loose = new EffectivePolicy(Policy.parse({ level: 'L2' }));
    const strict = new EffectivePolicy(Policy.parse({ level: 'L1' }));
    const t = new HttpTransport({ baseUrl: 'http://api.test', token: 'cxc_x', privateKeyPem: keys.privateKeyPem, egress: new EgressLog(dir), guard: { policy: strict }, fetchImpl: f });
    await expect(t.send('part', 'PUT', '/v1/ingest/snapshots/i/parts/0', snapshot(loose).parts[0]!.body)).rejects.toBeInstanceOf(PolicyViolationError);
    expect(sent).toEqual([]);
  });

  it('sends nothing when the egress log cannot be written', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egress-'));
    await writeFile(join(dir, 'egress.log'), '');
    await chmod(join(dir, 'egress.log'), 0o400);
    const { f, sent } = recorder();
    const policy = new EffectivePolicy(Policy.parse({}));
    const t = new HttpTransport({ baseUrl: 'http://api.test', token: 'cxc_x', privateKeyPem: keys.privateKeyPem, egress: new EgressLog(dir), guard: { policy }, fetchImpl: f });
    await expect(t.send('heartbeat', 'POST', '/v1/collector/heartbeat', Buffer.from('{}'))).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it('refuses redirects to another host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egress-'));
    const t = new HttpTransport({ baseUrl: 'http://api.test', token: 'cxc_x', privateKeyPem: keys.privateKeyPem, egress: new EgressLog(dir), guard: { policy: new EffectivePolicy(Policy.parse({})) }, fetchImpl: recorder().f });
    await expect(t.send('tasks', 'GET', 'http://evil.test/x', null)).rejects.toThrow(/different host/);
  });
});


describe('transport timeouts and retries', () => {
  const policy = new EffectivePolicy(Policy.parse({ level: 'L2' }));
  const transport = async (f: typeof fetch, extra: { timeoutMs?: number; retries?: number } = {}) => {
    const dir = await mkdtemp(join(tmpdir(), 'egress-'));
    const waits: number[] = [];
    const t = new HttpTransport({ baseUrl: 'http://api.test', token: 'cxc_x', privateKeyPem: keys.privateKeyPem, egress: new EgressLog(dir), guard: { policy }, fetchImpl: f, sleep: async (ms) => void waits.push(ms), ...extra });
    const log = async () => (await readFile(join(dir, 'egress.log'), 'utf8')).trim().split('\n');
    return { t, waits, log };
  };

  it('retries a 503 and a network error, signing and logging each attempt', async () => {
    const signatures: string[] = [];
    let n = 0;
    const f = (async (_url: URL, init: RequestInit) => {
      signatures.push((init.headers as Record<string, string>)['ctx-signature']!);
      n++;
      if (n === 1) return new Response(JSON.stringify({ code: 'storage_unavailable' }), { status: 503, headers: { 'retry-after': '5' } });
      if (n === 2) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const { t, waits, log } = await transport(f);
    expect((await t.send('tasks', 'GET', '/v1/collector/tasks?wait=0', null)).json).toEqual({ ok: true });
    expect(waits).toEqual([5000, 4000]); // Retry-After first, then exponential backoff
    expect(await log()).toHaveLength(3);
    expect(new Set(signatures).size).toBe(3);
  });

  it('turns a hung request into a retryable 504 and gives up after the retries', async () => {
    const f = ((_url: URL, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const { t, waits } = await transport(f, { timeoutMs: 20, retries: 2 });
    await expect(t.send('tasks', 'GET', '/v1/collector/tasks?wait=0', null)).rejects.toMatchObject({ status: 504, code: 'timeout' });
    expect(waits).toEqual([2000, 4000]);
  });

  it('does not retry client errors or refused redirects', async () => {
    let n = 0;
    const bad = (async () => (n++, new Response(JSON.stringify({ code: 'validation_failed' }), { status: 400 }))) as unknown as typeof fetch;
    await expect((await transport(bad)).t.send('tasks', 'GET', '/v1/collector/tasks', null)).rejects.toMatchObject({ status: 400 });
    expect(n).toBe(1);
    const redirect = (async () => (n++, new Response(null, { status: 302, headers: { location: 'http://elsewhere.test/' } }))) as unknown as typeof fetch;
    await expect((await transport(redirect)).t.send('tasks', 'GET', '/v1/collector/tasks', null)).rejects.toThrow(/redirect/);
    expect(n).toBe(2);
  });
});

describe('server-bound egress entries', () => {
  const request = (path: string, sha256: string) => ({ ts: '2026-12-01T00:00:00.000Z', method: 'POST', path, sha256, bytes: 2, kind: 'manifest' });
  const source = { ts: '2026-12-01T00:00:00.000Z', kind: 'source', source: 'wh', sourceKind: 'postgres', host: 'db.example.test', port: 5432 };
  const lines = (entries: object[]) => `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;

  it('reads a log written before source entries existed unchanged', () => {
    const old = [request('/v1/collector/register', 'a'), request('/v1/ingest/snapshots', 'b')];
    expect(serverBoundEntries(lines(old))).toEqual(old);
  });

  it('leaves out source entries and dry runs, keeping the order of requests', () => {
    const log = lines([source, request('/v1/ingest/snapshots', 'b'), { ...request('/v1/ingest/snapshots', 'c'), dryRun: true }, { ...source, host: 'db2.example.test' }, request('/v1/collector/heartbeat', 'd')]);
    expect(serverBoundEntries(log).map((e) => `${e.method} ${e.path} ${e.sha256}`)).toEqual(['POST /v1/ingest/snapshots b', 'POST /v1/collector/heartbeat d']);
  });

  it('is empty for an empty log', () => {
    expect(serverBoundEntries('')).toEqual([]);
  });
});
