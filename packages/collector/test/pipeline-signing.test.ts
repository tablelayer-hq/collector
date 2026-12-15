import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PipelineRunLedger, generateKeyPair, signPipeline, type PipelineInput, type PipelineKey } from '@ctx/protocol';
import { recordedSources } from '@ctx/pipeline';
import { CollectorConfig } from '../src/config.ts';
import { PipelineKeyStore, executePipelineTask } from '../src/index.ts';

// Pipeline signing on the collector: the workspace's Ed25519 keys come from the
// control plane (cached in the state directory) or are pinned in the config. The
// signature covers computePipelineHash; the pipeline names its key (kid), rotation
// retires old keys without breaking what they signed, revoked keys verify nothing,
// and unsigned pipelines run only when pipelines.allowUnsigned is on.

const sources = recordedSources({ streams: { 'src.subscriptions': { pages: [[{ id: 's1', status: 'active' }, { id: 's2', status: 'canceled' }]] } } });
const doc: PipelineInput = {
  protocol: 'ctx.pipeline/1',
  id: 'pl:signing',
  version: 1,
  sources: { src: { kind: 'api', connector: 'stripe' } },
  steps: [
    { id: 'subs', op: 'fetch', source: 'src', stream: 'subscriptions', columns: { '$.id': { name: 'id', type: 'text' }, '$.status': { name: 'status', type: 'text' } } },
    { id: 'report', op: 'report', input: 'subs', columns: ['id'] },
  ],
  output: { step: 'report', destinations: ['local'] },
} as PipelineInput;

// kid as the control plane derives it: 'pk_' + 16 hex of sha256 of the raw public key.
const kidOf = (publicKey: string) => `pk_${createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 16)}`;
const k1 = generateKeyPair();
const k2 = generateKeyPair();
const listed = (k: typeof k1, status: PipelineKey['status']): PipelineKey => ({ kid: kidOf(k.publicKey), publicKey: k.publicKey, status, alg: 'ed25519', createdAt: '2026-12-01T00:00:00.000Z', retiredAt: null });

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'signing-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const config = (pipelines: Record<string, unknown> = {}) => CollectorConfig.parse({ sources: [{ id: 'src', kind: 'api', connector: 'stripe', auth: { type: 'bearer', token: 't' } }], pipelines });

/** A key store over a fake control plane whose key list the test changes. */
async function store(list: PipelineKey[] | (() => PipelineKey[]), pinned: Array<string | { kid: string; publicKey: string }> = []) {
  const stateDir = await mkdtemp(join(dir, 'state-'));
  const calls = { n: 0 };
  const keys = new PipelineKeyStore({
    stateDir,
    pinned,
    fetch: async () => {
      calls.n++;
      return typeof list === 'function' ? list() : list;
    },
  });
  return { keys, calls, stateDir };
}

async function run(pipeline: PipelineInput, keys: PipelineKeyStore, opts: { allowUnsignedConfig?: boolean; allowUnsignedTask?: boolean } = {}) {
  const out = await executePipelineTask(
    { pipeline, ...(opts.allowUnsignedTask ? { allowUnsigned: true } : {}) },
    { config: config({ allowUnsigned: opts.allowUnsignedConfig ?? false }), stateDir: dir, keys, sources },
  );
  return out.status === 'ok' ? { ledger: PipelineRunLedger.parse(out.result) } : { error: out.error! };
}

describe('pipeline signatures on the collector', () => {
  it('valid: a pipeline signed by the active key runs, and the ledger says signed', async () => {
    const { keys, calls } = await store([listed(k1, 'active')]);
    const { ledger } = await run(signPipeline(doc, k1.privateKeyPem, kidOf(k1.publicKey)), keys);
    expect(ledger).toMatchObject({ signed: true, status: 'ok' });
    expect(calls.n).toBe(1);
  });

  it('tampered: a changed pipeline or a changed signature is refused', async () => {
    const { keys } = await store([listed(k1, 'active')]);
    const signed = signPipeline(doc, k1.privateKeyPem, kidOf(k1.publicKey));
    expect(await run({ ...signed, version: 2 }, keys)).toEqual({ error: { code: 'pipeline_refused', message: 'content_hash_mismatch' } });
    const steps = structuredClone(signed.steps!);
    (steps[1] as { columns: string[] }).columns = ['id', 'status'];
    expect(await run({ ...signed, steps }, keys)).toEqual({ error: { code: 'pipeline_refused', message: 'content_hash_mismatch' } });
    // Hash recomputed by whoever changed it, but they do not have the key.
    const forged = { ...signPipeline({ ...doc, version: 2 } as PipelineInput, k2.privateKeyPem, kidOf(k1.publicKey)) };
    expect(await run(forged, keys)).toEqual({ error: { code: 'pipeline_refused', message: 'signature_invalid' } });
  });

  it('unknown kid: the list is fetched again once, then the pipeline is refused', async () => {
    const { keys, calls } = await store([listed(k1, 'active')]);
    await keys.refresh();
    expect(calls.n).toBe(1);
    const result = await run(signPipeline(doc, k2.privateKeyPem, kidOf(k2.publicKey)), keys);
    expect(result).toEqual({ error: { code: 'pipeline_refused', message: 'unknown_kid' } });
    expect(calls.n).toBe(2);
  });

  it('rotated: a new kid is picked up by refreshing, and the retired key still verifies what it signed', async () => {
    let list = [listed(k1, 'active')];
    const { keys, calls, stateDir } = await store(() => list);
    const old = signPipeline(doc, k1.privateKeyPem, kidOf(k1.publicKey));
    expect((await run(old, keys)).ledger?.signed).toBe(true);
    list = [listed(k1, 'retired'), listed(k2, 'active')];
    const fresh = signPipeline(doc, k2.privateKeyPem, kidOf(k2.publicKey));
    expect((await run(fresh, keys)).ledger?.signed).toBe(true);
    expect(calls.n).toBe(2);
    expect((await run(old, keys)).ledger?.signed).toBe(true);
    // The rotated list is cached in the state directory, readable by the collector only.
    const cached = JSON.parse(await readFile(join(stateDir, 'pipeline-keys.json'), 'utf8')) as { keys: PipelineKey[] };
    expect(cached.keys.map((k) => k.status)).toEqual(['retired', 'active']);
  });

  it('revoked: a pipeline signed by a revoked key is refused', async () => {
    const { keys } = await store([listed(k1, 'revoked'), listed(k2, 'active')]);
    expect(await run(signPipeline(doc, k1.privateKeyPem, kidOf(k1.publicKey)), keys)).toEqual({ error: { code: 'pipeline_refused', message: 'key_revoked' } });
  });

  it('offline: keys pinned in the config verify without the control plane', async () => {
    const stateDir = await mkdtemp(join(dir, 'offline-'));
    const keys = new PipelineKeyStore({ stateDir, pinned: config({ trustedKeys: [{ kid: kidOf(k1.publicKey), publicKey: k1.publicKey }] }).pipelines.trustedKeys });
    expect((await run(signPipeline(doc, k1.privateKeyPem, kidOf(k1.publicKey)), keys)).ledger).toMatchObject({ signed: true, status: 'ok' });
    expect(await run(signPipeline(doc, k2.privateKeyPem, kidOf(k2.publicKey)), keys)).toEqual({ error: { code: 'pipeline_refused', message: 'unknown_kid' } });
  });

  it('a failed refresh keeps the cached list', async () => {
    const { keys, stateDir } = await store([listed(k1, 'active')]);
    await keys.refresh();
    const failing = new PipelineKeyStore({ stateDir, pinned: [], maxAgeMs: 0, fetch: async () => Promise.reject(new Error('503')) });
    const errors: string[] = [];
    const original = console.error;
    console.error = (s: string) => errors.push(s);
    try {
      expect((await run(signPipeline(doc, k1.privateKeyPem, kidOf(k1.publicKey)), failing)).ledger?.signed).toBe(true);
    } finally {
      console.error = original;
    }
    expect(errors.join()).toMatch(/refresh failed/);
  });

  it('unsigned: refused unless pipelines.allowUnsigned is on (and the task allows it); then it runs as unverified', async () => {
    const { keys } = await store([listed(k1, 'active')]);
    expect(await run(doc, keys)).toEqual({ error: { code: 'pipeline_refused', message: 'unsigned' } });
    expect(await run(doc, keys, { allowUnsignedTask: true })).toEqual({ error: { code: 'pipeline_refused', message: 'unsigned' } });
    expect(await run(doc, keys, { allowUnsignedConfig: true })).toEqual({ error: { code: 'pipeline_refused', message: 'unsigned' } });
    expect((await run(doc, keys, { allowUnsignedConfig: true, allowUnsignedTask: true })).ledger).toMatchObject({ signed: false, status: 'unverified' });
  });

  it('the CLI refuses an unsigned pipeline without --allow-unsigned or the config flag (exit 2)', async () => {
    const { main } = await import('../src/cli.ts');
    const cfg = join(dir, 'collector.yaml');
    await writeFile(cfg, 'sources:\n  - id: src\n    kind: api\n    connector: stripe\n    auth: { type: bearer, token: t }\n');
    await writeFile(join(dir, 'unsigned.json'), JSON.stringify(doc));
    const errors: string[] = [];
    const original = console.error;
    console.error = (s: string) => errors.push(s);
    try {
      expect(await main(['node', 'cli', 'pipeline', 'run', join(dir, 'unsigned.json'), '-c', cfg, '--state-dir', join(dir, 'cli-state')])).toBe(2);
    } finally {
      console.error = original;
      process.exitCode = 0;
    }
    expect(errors.join()).toMatch(/unsigned/);
  });
});
