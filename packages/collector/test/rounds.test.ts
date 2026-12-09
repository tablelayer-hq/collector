import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Policy, generateKeyPair, type Task } from '@ctx/protocol';
import { CollectorConfig } from '../src/config.ts';
import { executeTask, snapshotSources } from '../src/runner.ts';

// A source that stops answering fails its own snapshot or task with error class
// `timeout`; the other sources in the round are still snapshotted and sent.

let server: Server;
let dir = '';
let silent = '';
const sockets = new Set<Socket>();
const keys = generateKeyPair();

beforeAll(async () => {
  server = createServer((s) => {
    sockets.add(s);
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  silent = `postgres://u:p@127.0.0.1:${(server.address() as AddressInfo).port}/db`;
  dir = await mkdtemp(join(tmpdir(), 'rounds-'));
  // A recorded source answers without a network, standing in for a healthy one.
  await writeFile(join(dir, 'recorded.json'), JSON.stringify({ namespaces: [{ path: ['DB', 'S'], comment: null }], datasets: [{ namespace: ['DB', 'S'], name: 'T', kind: 'table', rowCount: 1, rowCountQuality: 'exact', comment: null, freshnessAt: null, keys: { primary: [], unique: [], foreign: [] }, fields: [{ name: 'ID', ordinal: 1, nativeType: 'NUMBER', logicalType: 'integer', nullable: false, comment: null }] }], lineage: [], usage: [], artifacts: [], failedNamespaces: [] }));
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
});

const config = () =>
  CollectorConfig.parse({
    sources: [
      { id: 'stalled', kind: 'postgres', connection: silent, timeouts: { connectSeconds: 1, querySeconds: 1 } },
      { id: 'healthy', kind: 'snowflake', recording: join(dir, 'recorded.json') },
    ],
  });

describe('collector rounds', () => {
  it('a stalled source fails with timeout and the next source is still sent', async () => {
    const cfg = config();
    const sent: string[] = [];
    const started = Date.now();
    const rounds = await snapshotSources(cfg.sources, { config: cfg, serverPolicy: Policy.parse({}), policyVersion: 1, collectorId: 'col', privateKeyPem: keys.privateKeyPem }, async (source) => {
      sent.push(source.id);
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(rounds).toEqual([
      { id: 'stalled', status: 'error', errorClass: 'timeout', message: expect.any(String) },
      { id: 'healthy', status: 'ok' },
    ]);
    expect(sent).toEqual(['healthy']);
  });

  it('a task on a stalled source returns a timeout error instead of holding the task loop', async () => {
    const task = { id: 't1', kind: 'validate.sql', source: 'stalled', input: { source: 'stalled', dialect: 'postgres', sql: 'SELECT 1', purpose: 'draft' }, leaseExpiresAt: new Date().toISOString() } as Task;
    const started = Date.now();
    const outcome = await executeTask(task, config());
    expect(Date.now() - started).toBeLessThan(10_000);
    // Validation reports the failure as its result: the source did not answer in time.
    expect(outcome).toMatchObject({ status: 'ok', result: { status: 'fail', errorClass: 'timeout' } });
  });
});
