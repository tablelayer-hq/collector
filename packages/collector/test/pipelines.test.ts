import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PipelineRunLedger, signPipeline, type PipelineInput, type Task } from '@ctx/protocol';
import { comparableLedger, recordedSources, type PipelineSources, type RecordedInputs } from '@ctx/pipeline';
import { CollectorConfig } from '../src/config.ts';
import { collectorSources, executeTask, runCollectorPipeline } from '../src/index.ts';
import { main } from '../src/cli.ts';

// The worked example through the collector: the real Stripe and Intercom connector
// specs (connector-kit runtime, paging, egress checks) against a local stand-in that
// serves the conformance suite's recorded pages, and the product database's rows from
// the recording. The result goes to the local destination; the task returns the ledger.

const root = new URL('../../../fixtures/pipelines/', import.meta.url).pathname;
const example = join(root, 'support-load-by-usage-tier');
const json = async <T>(p: string) => JSON.parse(await readFile(p, 'utf8')) as T;

let server: Server;
let base = '';
let dir = '';
let inputs: RecordedInputs;
let key: { privateKeyPem: string; publicKey: string };
let signed: PipelineInput;

/** Stripe pages by `starting_after` (last id of the previous page); Intercom by a cursor. */
function serve(req: { url?: string | undefined }): unknown {
  const url = new URL(req.url ?? '/', 'http://x');
  const stripe = (name: string) => {
    const pages = inputs.streams![`stripe.${name}`]!.pages as Array<Array<{ id: string }>>;
    const after = url.searchParams.get('starting_after');
    const i = after ? pages.findIndex((p) => p[p.length - 1]!.id === after) + 1 : 0;
    return { object: 'list', data: pages[i] ?? [], has_more: i < pages.length - 1 };
  };
  const intercom = (name: string, field: string) => {
    const pages = inputs.streams![`intercom.${name}`]!.pages;
    const i = Number(url.searchParams.get('starting_after')?.slice(1) ?? 0);
    return { type: 'list', [field]: pages[i] ?? [], pages: i < pages.length - 1 ? { next: { starting_after: `p${i + 1}` } } : {} };
  };
  switch (url.pathname) {
    case '/v1/subscriptions':
      return stripe('subscriptions');
    case '/v1/customers':
      return stripe('customers');
    case '/contacts':
      return intercom('contacts', 'data');
    case '/conversations':
      return intercom('conversations', 'conversations');
    default:
      return null;
  }
}

beforeAll(async () => {
  inputs = await json(join(example, 'inputs.json'));
  key = await json(join(root, 'fixture-key.json'));
  signed = signPipeline(await json<PipelineInput>(join(example, 'pipeline.json')), key.privateKeyPem);
  server = createServer((req, res) => {
    const body = serve(req);
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? { error: 'not found' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), 'pipelines-'));
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
});

const config = (extra: Record<string, unknown> = {}) =>
  CollectorConfig.parse({
    sources: [
      { id: 'stripe', kind: 'api', connector: 'stripe', baseUrl: base, allowPrivateHosts: true, auth: { type: 'bearer', token: 'rk_test' } },
      { id: 'intercom', kind: 'api', connector: 'intercom', baseUrl: base, allowPrivateHosts: true, auth: { type: 'oauth2', accessToken: 'tok' } },
      { id: 'app_pg', kind: 'postgres', connection: 'postgres://u:p@127.0.0.1:1/app' },
    ],
    pipelines: { trustedKeys: [key.publicKey], ...extra },
  });

/** API streams through the configured connectors; the Postgres rows from the recording. */
function mixed(cfg: CollectorConfig, pipeline: PipelineInput): PipelineSources & { close(): Promise<void> } {
  const live = collectorSources(cfg, pipeline as never);
  const recorded = recordedSources(inputs);
  return { readStream: live.readStream, query: recorded.query, aggregate: recorded.aggregate, close: live.close };
}

describe('pipelines in the collector', () => {
  it('runs the worked example over the connector runtime and gives the conformance ledger and result', async () => {
    const cfg = config();
    const sources = mixed(cfg, signed);
    const report = await runCollectorPipeline(signed, { config: cfg, stateDir: dir, sources, now: new Date('2026-12-15T09:00:00Z') });
    await sources.close();
    const expected = await json<{ ledger: unknown; result: unknown }>(join(example, 'expected.json'));
    expect(comparableLedger(report.ledger)).toEqual(expected.ledger);
    expect({ columns: report.result!.columns, rows: report.result!.rows }).toEqual(expected.result);
    expect(report.ledger.status).toBe('ok');
    // The result went to the local destination, readable by the collector's user only.
    expect(report.receipts).toEqual([{ destination: 'local', kind: 'local', location: expect.stringContaining(join(dir, 'results', 'support_load_by_usage_tier', '1')), rows: 4 }]);
    expect((await stat(report.receipts[0]!.location)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'results', 'support_load_by_usage_tier', '1', 'latest.json'))).isFile()).toBe(true);
  });

  it('refuses a pipeline source the collector does not have, or has with another connector', async () => {
    const cfg = CollectorConfig.parse({ sources: [{ id: 'stripe', kind: 'api', connector: 'paddle', auth: { type: 'bearer', token: 't' } }], pipelines: { trustedKeys: [key.publicKey] } });
    await expect(runCollectorPipeline(signed, { config: cfg, stateDir: dir })).rejects.toThrow(/pipeline source stripe expects connector stripe/);
    const missing = CollectorConfig.parse({ sources: [{ id: 'other', kind: 'postgres', connection: 'postgres://x' }], pipelines: { trustedKeys: [key.publicKey] } });
    await expect(runCollectorPipeline(signed, { config: missing, stateDir: dir })).rejects.toThrow(/pipeline source stripe is not configured/);
  });

  it('refuses a destination this install has not configured, before reading any source', async () => {
    const other = signPipeline({ ...(await json<PipelineInput>(join(example, 'pipeline.json'))), output: { step: 'report', destinations: ['powerbi'] } }, key.privateKeyPem);
    await expect(runCollectorPipeline(other, { config: config(), stateDir: dir })).rejects.toThrow(/not configured on this collector: powerbi/);
  });

  it('pipeline.run task: returns the ledger only, and runs unsigned pipelines only when the local config allows it', async () => {
    const pipeline = await json<PipelineInput>(join(example, 'pipeline.json'));
    const task = (input: unknown): Task => ({ id: 't1', kind: 'pipeline.run', source: '', input, leaseExpiresAt: '2026-12-15T10:00:00Z' });
    const refused = await executeTask(task({ pipeline, allowUnsigned: true }), config(), undefined, undefined, dir);
    expect(refused).toEqual({ status: 'error', error: { code: 'pipeline_refused', message: 'unsigned' } });

    const out = await executeTask(task({ pipeline: signed }), config(), undefined, undefined, dir);
    // No Postgres here: the query step fails, and the task still returns a ledger, not an error.
    expect(out.status).toBe('ok');
    const ledger = PipelineRunLedger.parse(out.result);
    expect(ledger).toMatchObject({ status: 'failed', failure: { step: 'usage', code: 'query_failed' } });
    expect(Object.keys(out.result as object)).not.toContain('rows');
  });

  it('CLI: pipeline run --json prints {result, ledger}, also when a guard fails (exit 7)', async () => {
    const cfgPath = join(dir, 'collector.yaml');
    const failing = { ...(await json<Record<string, unknown>>(join(root, 'unknown-category', 'pipeline.json'))) };
    await writeFile(join(dir, 'unknown.json'), JSON.stringify(failing));
    await writeFile(cfgPath, `sources:\n  - id: src\n    kind: api\n    connector: stripe\n    baseUrl: ${base}\n    allowPrivateHosts: true\n    auth: { type: bearer, token: t }\n`);
    const lines: string[] = [];
    const log = console.log;
    console.log = (s: string) => lines.push(s);
    let code: number;
    try {
      code = await main(['node', 'cli', 'pipeline', 'run', join(dir, 'unknown.json'), '-c', cfgPath, '--state-dir', join(dir, 'state'), '--allow-unsigned', '--json']);
    } finally {
      console.log = log;
      process.exitCode = 0;
    }
    expect(code).toBe(7);
    const out = JSON.parse(lines.join('\n')) as { result: unknown; ledger: { status: string; failure: { step: string; guard: string } } };
    expect(out.result).toBeNull();
    expect(out.ledger).toMatchObject({ status: 'failed', failure: { step: 'paying', guard: 'domain' } });
  });
});
