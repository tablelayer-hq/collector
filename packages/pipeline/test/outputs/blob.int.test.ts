import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { writeFileSync } from 'node:fs';
import { Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlobWriter } from '../../src/index.ts';
import { AZURITE_ACCOUNT, BlobContainer } from '../../src/outputs/azure/index.ts';
import { LoopbackContainer } from '../../../connectors/test/containers.ts';
import { TENANT, ctx, fakeService, sampleLedger, sampleResult, tenantCredential } from './helpers.ts';

// The Blob destination against Azurite (3.35.0, telemetry off): Parquet and CSV under
// results/<pipeline>/<version>/, with latest.* beside them. Azurite takes the account
// key; the managed-identity path is checked against a fake that records the bearer token.

const AZURITE = 'mcr.microsoft.com/azure-storage/azurite@sha256:647c63a91102a9d8e8000aab803436e1fc85fbb285e7ce830a82ee5d6661cf37';
let azurite: StartedTestContainer;
let accountUrl: string;
let container: BlobContainer;
const workDir = mkdtempSync(join(tmpdir(), 'blob-out-'));

beforeAll(async () => {
  azurite = await new LoopbackContainer(AZURITE, 'azurite')
    .withLoopbackPorts(10000)
    .withCommand(['azurite-blob', '--blobHost', '0.0.0.0', '--disableTelemetry', '--inMemoryPersistence', '--extentMemoryLimit', '64'])
    .withWaitStrategy(Wait.forLogMessage(/Azurite Blob service successfully listens/))
    .start();
  accountUrl = `http://127.0.0.1:${azurite.getMappedPort(10000)}/${AZURITE_ACCOUNT.account}`;
  container = new BlobContainer({ accountUrl, container: 'results', auth: { kind: 'shared_key', key: AZURITE_ACCOUNT } });
  await container.ensure();
}, 120_000);

afterAll(async () => {
  await azurite?.stop();
});

async function readParquet(bytes: Uint8Array, sql: string) {
  const dir = mkdtempSync(join(tmpdir(), 'blob-read-'));
  writeFileSync(join(dir, 'r.parquet'), bytes);
  const conn = await (await DuckDBInstance.create(':memory:')).connect();
  return (await conn.runAndReadAll(sql.replace('$file', `'${join(dir, 'r.parquet')}'`))).getRowObjectsJson();
}

describe('Blob destination (Azurite)', { timeout: 60_000 }, () => {
  it('writes Parquet and CSV for the run and as latest', async () => {
    const writer = new BlobWriter({ accountUrl, container: 'results', auth: { kind: 'shared_key', key: AZURITE_ACCOUNT }, formats: ['parquet', 'csv'], workDir });
    const result = sampleResult();
    const receipt = await writer.write(result, sampleLedger(result), ctx());
    const names: string[] = [];
    for await (const page of container.list('results/support_load/3/')) names.push(...page);
    expect(names.sort()).toEqual([`results/support_load/3/latest.csv`, `results/support_load/3/latest.parquet`, `results/support_load/3/${result.run}.csv`, `results/support_load/3/${result.run}.parquet`].sort());
    expect(receipt.location).toBe(`${accountUrl}/results/results/support_load/3/${result.run}.parquet`);
    const parquet = (await container.get(`results/support_load/3/${result.run}.parquet`))!;
    const rows = await readParquet(parquet, 'SELECT tier, tickets, revenue::VARCHAR AS revenue, active, day::VARCHAR AS day FROM $file ORDER BY tickets DESC');
    expect(rows[0]).toEqual({ tier: 'free', tickets: '120', revenue: '1200.50', active: true, day: '2026-12-01' });
    const types = await readParquet(parquet, "SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM $file)");
    expect(types.map((t) => t['column_type'])).toEqual(['VARCHAR', 'BIGINT', 'DOUBLE', 'DECIMAL(18,2)', 'BOOLEAN', 'DATE', 'TIMESTAMP WITH TIME ZONE']);
    const csv = new TextDecoder().decode((await container.get('results/support_load/3/latest.csv'))!);
    expect(csv.split('\n')[0]).toBe('tier,tickets,per_account,revenue,active,day,updated_at');
    // A second run replaces latest.* and keeps the first run's files.
    const second = sampleResult();
    await writer.write(second, sampleLedger(second), ctx());
    names.length = 0;
    for await (const page of container.list('results/support_load/3/')) names.push(...page);
    expect(names).toHaveLength(6);
  });

  it('fails clearly on a container that does not exist', async () => {
    const writer = new BlobWriter({ accountUrl, container: 'missing', auth: { kind: 'shared_key', key: AZURITE_ACCOUNT }, formats: ['csv'], workDir });
    const result = sampleResult();
    await expect(writer.write(result, sampleLedger(result), ctx())).rejects.toMatchObject({ code: 'write_failed', message: expect.stringMatching(/blob missing: .*404 ContainerNotFound/) });
  });
});

describe('Blob destination with a managed identity', () => {
  it('sends the storage token as a bearer and reports its tenant', async () => {
    const svc = fakeService(() => new Response(null, { status: 201 }));
    const cred = tenantCredential(TENANT);
    const writer = new BlobWriter({ accountUrl: 'https://acct.blob.core.windows.net', container: 'results', auth: { kind: 'token', credential: cred }, formats: ['csv'], workDir, fetchImpl: svc.fetch });
    const result = sampleResult();
    await writer.write(result, sampleLedger(result), ctx());
    expect(svc.calls.map((c) => c.url.pathname)).toEqual([`/results/results/support_load/3/${result.run}.csv`, '/results/results/support_load/3/latest.csv']);
    expect(svc.calls[0]!.headers.get('authorization')).toMatch(/^Bearer ey/);
    expect(svc.calls[0]!.headers.get('content-md5')).toBeTruthy();
    expect(await writer.tenantId!()).toBe(TENANT);
    expect(cred.resources.every((r) => r === 'https://storage.azure.com/')).toBe(true);
  });

  it('accepts an account key only for an emulator on loopback', () => {
    expect(() => new BlobWriter({ accountUrl: 'https://acct.blob.core.windows.net', container: 'results', auth: { kind: 'shared_key', key: AZURITE_ACCOUNT }, formats: ['csv'], workDir })).toThrow(/emulator on loopback/);
  });
});
