import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FabricLakehouseWriter } from '../../src/index.ts';
import { OTHER_TENANT, TENANT, ctx, fakeService, json, noSleep, sampleLedger, sampleResult, tenantCredential, type Call } from './helpers.ts';

// The Fabric Lakehouse writer against fakes of OneLake (ADLS Gen2: create, append,
// flush) and the Fabric REST API (load table, a long-running operation).

const WS = '0a0a0a0a-1111-2222-3333-444444444444';
const LH = '0b0b0b0b-1111-2222-3333-444444444444';

function fakeFabric(statuses: string[] = ['Running', 'Succeeded']) {
  let poll = 0;
  return fakeService((c: Call) => {
    if (c.url.host === 'onelake.dfs.fabric.microsoft.com') {
      const action = c.url.searchParams.get('action');
      if (c.method === 'PUT') return new Response(null, { status: 201 });
      if (action === 'append') return new Response(null, { status: 202 });
      if (action === 'flush') return new Response(null, { status: 200 });
    }
    if (c.url.pathname.endsWith('/load')) return new Response(null, { status: 202, headers: { location: 'https://api.fabric.microsoft.com/v1/operations/op-1', 'retry-after': '1' } });
    if (c.url.pathname === '/v1/operations/op-1') {
      const status = statuses[Math.min(poll++, statuses.length - 1)]!;
      return json(status === 'Failed' ? { status, error: { errorCode: 'InvalidParquet' } } : { status });
    }
    return json({}, 404);
  });
}

const writer = (svc: { fetch: typeof fetch }, cred = tenantCredential(TENANT)) => new FabricLakehouseWriter({ workspaceId: WS, lakehouseId: LH, folder: 'metrics', credential: cred, workDir: mkdtempSync(join(tmpdir(), 'fabric-')), fetchImpl: svc.fetch, sleep: noSleep });

describe('Fabric Lakehouse', () => {
  it('writes Parquet through OneLake, loads it into the table and follows the operation', async () => {
    const svc = fakeFabric();
    const result = sampleResult();
    const receipt = await writer(svc).write(result, sampleLedger(result), ctx());
    const file = `/${WS}/${LH}/Files/metrics/support_load/3/${result.run}.parquet`;
    expect(svc.calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`)).toEqual([
      `PUT ${file}?resource=file`,
      `PATCH ${file}?action=append&position=0`,
      `PATCH ${file}?action=flush&position=${svc.calls[1]!.body.length}`,
      `POST /v1/workspaces/${WS}/lakehouses/${LH}/tables/pl_support_load/load`,
      'GET /v1/operations/op-1',
      'GET /v1/operations/op-1',
    ]);
    expect(JSON.parse(svc.calls[3]!.body.toString())).toEqual({ relativePath: `Files/metrics/support_load/3/${result.run}.parquet`, pathType: 'File', mode: 'Overwrite', recursive: false, formatOptions: { format: 'Parquet' } });
    // The appended bytes are the Parquet file of the result.
    const dir = mkdtempSync(join(tmpdir(), 'fabric-read-'));
    writeFileSync(join(dir, 'r.parquet'), svc.calls[1]!.body);
    const conn = await (await DuckDBInstance.create(':memory:')).connect();
    const rows = (await conn.runAndReadAll(`SELECT tier, tickets, revenue::VARCHAR AS revenue FROM '${join(dir, 'r.parquet')}' ORDER BY tickets DESC`)).getRowObjectsJson();
    expect(rows[0]).toEqual({ tier: 'free', tickets: '120', revenue: '1200.50' });
    expect(receipt).toMatchObject({ kind: 'fabric', rows: 4 });
  });

  it('fails when the load fails, with the operation’s error code', async () => {
    const result = sampleResult();
    await expect(writer(fakeFabric(['Failed'])).write(result, sampleLedger(result), ctx())).rejects.toThrow(/load table failed \(InvalidParquet\)/);
  });

  it('refuses an operation Location on another host', async () => {
    const svc = fakeService((c) => (c.url.pathname.endsWith('/load') ? new Response(null, { status: 202, headers: { location: 'https://collector-results.example.test/op' } }) : new Response(null, { status: c.method === 'PUT' ? 201 : c.url.searchParams.get('action') === 'append' ? 202 : 200 })));
    const result = sampleResult();
    await expect(writer(svc).write(result, sampleLedger(result), ctx())).rejects.toThrow(/not this destination's host/);
    expect(svc.calls.some((c) => c.url.host === 'collector-results.example.test')).toBe(false);
  });

  it('reports a tenant only when the OneLake and Fabric tokens agree', async () => {
    expect(await writer(fakeFabric()).tenantId()).toBe(TENANT);
    let n = 0;
    const mixed = { kind: 'static', getToken: async () => (n++ === 0 ? (await tenantCredential(TENANT).getToken('x')) : await tenantCredential(OTHER_TENANT).getToken('y')) };
    expect(await writer(fakeFabric(), mixed as never).tenantId()).toBe('');
  });
});
