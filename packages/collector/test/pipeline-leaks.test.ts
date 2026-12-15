import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PIPELINE_RESULT_SCHEMA, Policy, generateKeyPair, signPipeline, signTaskResult, type PipelineInput, type Task } from '@ctx/protocol';
import { EffectivePolicy } from '@ctx/policy';
import { recordedSources } from '@ctx/pipeline';
import { CollectorConfig } from '../src/config.ts';
import { EgressLog, FileTransport, HttpTransport, ResultEgressError, executePipelineTask, postTaskResult, runCollectorPipeline } from '../src/index.ts';

// R12 leak tests: canary values planted in source rows reach the result (that is the
// point) but never a ledger, a task result, a log line, the egress log or any request
// to the control plane, including when guards fail and when a step errors on a value.

const CANARY = 'canary-7f3a9c';
const rows = [
  { id: `${CANARY}-id-1`, email: `${CANARY}@leak.test`, status: 'active', amount: 1200 },
  { id: `${CANARY}-id-2`, email: `X${CANARY}@leak.test `, status: `${CANARY}_status`, amount: `${CANARY}-amount` },
  { id: `${CANARY}-id-3`, email: null, status: 'active', amount: 300 },
];
const sources = recordedSources({ streams: { 'src.charges': { pages: [rows] } } });
const keys = generateKeyPair();

const pipeline = (filter: Record<string, unknown>, severity: 'warn' | 'fail'): PipelineInput =>
  signPipeline(
    {
      protocol: 'ctx.pipeline/1',
      id: 'pl:leak',
      version: 1,
      sources: { src: { kind: 'api', connector: 'stripe' } },
      steps: [
        { id: 'charges', op: 'fetch', source: 'src', stream: 'charges', columns: { '$.id': { name: 'id', type: 'text' }, '$.email': { name: 'email', type: 'text' }, '$.status': { name: 'status', type: 'text' }, '$.amount': { name: 'amount', type: 'bigint' } }, guards: { types: { severity } } },
        { id: 'norm', op: 'normalize', input: 'charges', ops: [{ op: 'email_canonical', field: 'email', as: 'email_key' }] },
        { id: 'kept', op: 'filter', input: 'norm', predicate: filter, nulls: 'keep', guards: { domain: { field: 'status', expected: ['active', 'canceled'], onUnknown: severity } } },
        { id: 'report', op: 'report', input: 'kept', columns: ['id', 'email_key', 'status'] },
      ],
      output: { step: 'report', destinations: ['local'] },
    } as PipelineInput,
    keys.privateKeyPem,
  );

const passing = pipeline({ op: 'not_in', field: 'status', values: ['canceled'] }, 'warn');
const guardFails = pipeline({ op: 'not_in', field: 'status', values: ['canceled'] }, 'fail');
// Comparing text to a number makes DuckDB quote the offending value in its error.
const engineError = pipeline({ op: '>=', field: 'email', value: 3 }, 'warn');

let dir = '';
const logged: string[] = [];
const original = { log: console.log, error: console.error, warn: console.warn };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'leaks-'));
  for (const k of ['log', 'error', 'warn'] as const) console[k] = (...a: unknown[]) => logged.push(a.map(String).join(' '));
});
afterAll(async () => {
  Object.assign(console, original);
  await rm(dir, { recursive: true, force: true });
});

const config = () => CollectorConfig.parse({ sources: [{ id: 'src', kind: 'api', connector: 'stripe', auth: { type: 'bearer', token: 't' } }], pipelines: { trustedKeys: [keys.publicKey] } });

function recorder() {
  const sent: string[] = [];
  const f = (async (_url: URL, init: RequestInit) => {
    sent.push(Buffer.from((init.body as Buffer | undefined) ?? Buffer.alloc(0)).toString('utf8'));
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  return { f, sent };
}

describe('pipeline results never leave through the ledger, tasks, logs or the transport', () => {
  it('a passing run: the canary is in the result, not in the ledger', async () => {
    const report = await runCollectorPipeline(passing, { config: config(), stateDir: dir, sources });
    expect(JSON.stringify(report.result)).toContain(CANARY);
    expect(report.ledger.status).toBe('ok_with_warnings');
    expect(JSON.stringify(report.ledger)).not.toContain(CANARY);
    // The unknown status value is shown to the person running it, locally.
    expect(JSON.stringify(report.diagnostics)).toContain(`${CANARY}_status`);
  });

  it.each([
    ['passing', passing, 'ok_with_warnings'],
    ['guard failure', guardFails, 'failed'],
    ['engine error quoting a value', engineError, 'failed'],
  ])('%s: the task result, egress log, requests and log lines carry no canary', async (_name, p, status) => {
    const state = await mkdtemp(join(dir, 'state-'));
    const task: Task = { id: 'task-1', kind: 'pipeline.run', source: '', input: { pipeline: p }, leaseExpiresAt: '2026-12-15T10:00:00Z' };
    const outcome = await executePipelineTask(task.input, { config: config(), stateDir: state, sources });
    expect(outcome.status).toBe('ok');
    expect((outcome.result as { status: string }).status).toBe(status);
    const { f, sent } = recorder();
    const egress = new EgressLog(state);
    const transport = new HttpTransport({ baseUrl: 'https://api.example.test', token: 'cxc_x', privateKeyPem: keys.privateKeyPem, egress, guard: { policy: new EffectivePolicy(Policy.parse({})) }, fetchImpl: f });
    await postTaskResult(task, outcome, transport, keys.privateKeyPem);
    expect(sent).toHaveLength(1);
    for (const text of [JSON.stringify(outcome), ...sent, await readFile(egress.path, 'utf8'), ...logged]) expect(text).not.toContain(CANARY);
  });

  it('the transport refuses a result body aimed at the control plane, whatever its kind, and sends nothing', async () => {
    const report = await runCollectorPipeline(passing, { config: config(), stateDir: dir, sources });
    const { f, sent } = recorder();
    const egress = new EgressLog(dir);
    const transport = new HttpTransport({ baseUrl: 'https://api.example.test', token: 'cxc_x', privateKeyPem: keys.privateKeyPem, egress, guard: { policy: new EffectivePolicy(Policy.parse({})) }, fetchImpl: f, retries: 0 });
    const asTask = signTaskResult({ taskId: 't', status: 'ok', result: report.result }, keys.privateKeyPem);
    await expect(transport.send('task_result', 'POST', '/v1/collector/tasks/t/result', Buffer.from(JSON.stringify(asTask)))).rejects.toBeInstanceOf(ResultEgressError);
    await expect(transport.send('heartbeat', 'POST', '/v1/collector/heartbeat', Buffer.from(JSON.stringify({ counts: {}, note: report.result })))).rejects.toBeInstanceOf(ResultEgressError);
    // A ledger with rows added is not a ledger.
    const padded = signTaskResult({ taskId: 't', status: 'ok', result: { ...report.ledger, rows: report.result!.rows } }, keys.privateKeyPem);
    await expect(transport.send('task_result', 'POST', '/v1/collector/tasks/t/result', Buffer.from(JSON.stringify(padded)))).rejects.toBeInstanceOf(ResultEgressError);
    const dry = new FileTransport(join(dir, 'dry'), egress, { policy: new EffectivePolicy(Policy.parse({})) });
    await expect(dry.send('task_result', 'POST', '/x', Buffer.from(JSON.stringify(asTask)))).rejects.toBeInstanceOf(ResultEgressError);
    expect(sent).toEqual([]);
    expect(await readFile(egress.path, 'utf8').catch(() => '')).not.toContain(PIPELINE_RESULT_SCHEMA);
  });
});
