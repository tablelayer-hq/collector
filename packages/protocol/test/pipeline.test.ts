import { readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { PIPELINE_RUN_SCHEMA, Pipeline, PipelineRunLedger, canonicalize, computePipelineHash, generateKeyPair, signPipeline, verifyPipeline, type PipelineInput } from '../src/index.ts';
import { pipelineJsonSchemas } from '../scripts/export-schemas.ts';

const root = new URL('../../../', import.meta.url).pathname;
const fixtures = `${root}fixtures/pipelines/`;
const json = async (p: string) => JSON.parse(await readFile(p, 'utf8')) as Record<string, unknown>;

const minimal = () => ({
  protocol: 'ctx.pipeline/1',
  id: 'pl:minimal',
  version: 1,
  sources: { s: { kind: 'api', connector: 'stripe' } },
  steps: [
    { id: 't', op: 'fetch', source: 's', stream: 'charges', columns: { '$.id': { name: 'id', type: 'text' }, '$.status': { name: 'status', type: 'text' } } },
    { id: 'f', op: 'filter', input: 't', predicate: { op: 'in', field: 'status', values: ['paid'] }, nulls: 'drop' },
    { id: 'report', op: 'report', input: 'f', columns: ['id'] },
  ],
  output: { step: 'report', destinations: ['local'] },
});

describe('pipeline protocol (ctx.pipeline/1)', () => {
  it('parses every conformance pipeline, and parsing is stable (round trip)', async () => {
    for (const name of (await readdir(fixtures, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)) {
      const doc = await json(`${fixtures}${name}/pipeline.json`);
      const parsed = Pipeline.parse(doc);
      expect(Pipeline.parse(JSON.parse(JSON.stringify(parsed))), name).toEqual(parsed);
    }
  });

  it('the committed JSON Schema files match the zod schemas', async () => {
    for (const [name, schema] of Object.entries(pipelineJsonSchemas())) {
      expect(await json(`${root}packages/protocol/schemas/${name}`), `${name} is stale: run node packages/protocol/scripts/export-schemas.ts`).toEqual(JSON.parse(JSON.stringify(schema)));
    }
  });

  it('validates every pipeline example in docs/pipelines.md', async () => {
    const doc = await readFile(`${root}docs/pipelines.md`, 'utf8');
    const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
    const pipelines = blocks.filter((b) => b['protocol'] === 'ctx.pipeline/1');
    const ledgers = blocks.filter((b) => b['schema'] === PIPELINE_RUN_SCHEMA);
    expect(pipelines.length).toBeGreaterThan(0);
    expect(ledgers.length).toBeGreaterThan(0);
    for (const p of pipelines) expect(Pipeline.safeParse(p).error?.issues ?? []).toEqual([]);
    for (const l of ledgers) expect(PipelineRunLedger.safeParse(l).error?.issues ?? []).toEqual([]);
  });

  it('refuses a filter with no NULL decision, unknown references and a non-report output', () => {
    const p = minimal();
    delete (p.steps[1] as { nulls?: string }).nulls;
    expect(Pipeline.safeParse(p).error?.issues.map((i) => i.message).join()).toMatch(/declare nulls/);
    const q = minimal();
    (q.steps[1] as { input: string }).input = 'nope';
    expect(Pipeline.safeParse(q).error?.issues.map((i) => i.message).join()).toMatch(/reads unknown step nope/);
    const r = minimal();
    r.output.step = 'f';
    expect(Pipeline.safeParse(r).error?.issues.map((i) => i.message).join()).toMatch(/must be a report/);
  });

  it('takes SampleExpr comparisons ({op: ">="}), not a separate cmp form', () => {
    const p = minimal();
    (p.steps[1] as { predicate: unknown }).predicate = { op: '>=', field: 'status', value: 3 };
    expect(Pipeline.safeParse(p).success).toBe(true);
    (p.steps[1] as { predicate: unknown }).predicate = { op: 'cmp', field: 'status', cmp: '>=', value: 3 };
    expect(Pipeline.safeParse(p).success).toBe(false);
  });
});

describe('pipeline hash and signature', () => {
  it('matches the golden vector: parsed with defaults, JCS (RFC 8785), hash and signature left out', async () => {
    const v = await json(`${fixtures}hash-vector.json`);
    const { hash: _h, signature: _s, ...parsed } = Pipeline.parse(v['document']);
    expect(canonicalize(parsed)).toBe(v['canonical']);
    expect(computePipelineHash(v['document'] as never)).toBe(v['hash']);
    // Defaults written out, a stored hash, a kid and a signature give the same hash.
    expect(computePipelineHash(v['documentWithDefaults'] as never)).toBe(v['hash']);
    expect(computePipelineHash({ ...(v['document'] as object), kid: 'pk_0123456789abcdef' } as never)).toBe(v['hash']);
    expect(v['hash']).toBe('sha256:1ad1308e4773ef5fdc654118529473c73413795366df63de03b4cabd164814ac');
  });

  it('verifies a signed pipeline and refuses a changed one or a wrong stated hash', () => {
    const key = generateKeyPair();
    const signed = signPipeline(minimal() as unknown as PipelineInput, key.privateKeyPem);
    expect(verifyPipeline(signed, [key.publicKey])).toEqual({ ok: true });
    expect(verifyPipeline(signed, [generateKeyPair().publicKey])).toEqual({ ok: false, reason: 'signature_invalid' });
    expect(verifyPipeline({ ...signed, version: 2 }, [key.publicKey])).toEqual({ ok: false, reason: 'content_hash_mismatch' });
    expect(verifyPipeline({ ...minimal(), hash: signed.hash.replace(/.$/, '0') } as never, [])).toEqual({ ok: false, reason: 'content_hash_mismatch' });
    expect(verifyPipeline(minimal() as never, [])).toEqual({ ok: false, reason: 'unsigned' });
  });

  it('with a kid, verifies with that key only: unknown, revoked and retired keys', () => {
    const a = generateKeyPair();
    const b = generateKeyPair();
    const signed = signPipeline(minimal() as unknown as PipelineInput, a.privateKeyPem, 'pk_a');
    expect(signed.kid).toBe('pk_a');
    expect(verifyPipeline(signed, [{ kid: 'pk_a', publicKey: a.publicKey, status: 'retired' }])).toEqual({ ok: true, kid: 'pk_a' });
    expect(verifyPipeline(signed, [{ kid: 'pk_b', publicKey: a.publicKey }])).toEqual({ ok: false, reason: 'unknown_kid' });
    expect(verifyPipeline(signed, [{ kid: 'pk_a', publicKey: a.publicKey, status: 'revoked' }])).toEqual({ ok: false, reason: 'key_revoked' });
    expect(verifyPipeline(signed, [{ kid: 'pk_a', publicKey: b.publicKey, status: 'active' }])).toEqual({ ok: false, reason: 'signature_invalid' });
    // The signature is over the hash only, so a kid swapped in by someone else does not verify under another key.
    expect(verifyPipeline({ ...signed, kid: 'pk_b' }, [{ kid: 'pk_b', publicKey: b.publicKey }])).toEqual({ ok: false, reason: 'signature_invalid' });
  });
});

describe('run ledger', () => {
  const ledger = () => ({
    schema: PIPELINE_RUN_SCHEMA,
    run: 'plr_0123456789abcdef',
    pipeline: 'pl:minimal@1',
    pipelineHash: `sha256:${'a'.repeat(64)}`,
    executor: 'verified-runner',
    signed: true,
    status: 'ok',
    startedAt: '2026-12-15T00:00:00.000Z',
    finishedAt: '2026-12-15T00:00:01.000Z',
    warnings: 0,
    steps: { t: { op: 'fetch', rows_in: 3, rows_out: 3, conservation: 'holds', guards: { completeness: 'pass' }, ms: 4 } },
  });

  it('holds counts and guard outcomes only: unknown keys, text counts and free text are refused', () => {
    expect(PipelineRunLedger.safeParse(ledger()).success).toBe(true);
    expect(PipelineRunLedger.safeParse({ ...ledger(), rows: [['canary']] }).success).toBe(false);
    const withText = ledger();
    (withText.steps.t as Record<string, unknown>)['counts'] = { unknown_values: 'past_due' };
    expect(PipelineRunLedger.safeParse(withText).success).toBe(false);
    const withValues = ledger();
    (withValues.steps.t as Record<string, unknown>)['values'] = ['a@example.com'];
    expect(PipelineRunLedger.safeParse(withValues).success).toBe(false);
    const withMessage = ledger();
    (withMessage.steps.t as Record<string, unknown>)['warning'] = 'value "a@example.com" not expected';
    expect(PipelineRunLedger.safeParse(withMessage).success).toBe(false);
  });
});
