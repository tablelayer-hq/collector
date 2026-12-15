import { describe, expect, it } from 'vitest';
import { PowerBiWriter } from '../../src/index.ts';
import { TENANT, ctx, fakeService, json, noSleep, sampleLedger, sampleResult, tenantCredential, type Call } from './helpers.ts';

// The Power BI push semantic model writer against a recorded-shape fake of the REST API
// (api.powerbi.com/v1.0/myorg): create the model once, then replace the Result rows
// and append a Runs row on every run.

const WS = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function fakePowerBi(existing: Array<{ id: string; name: string }> = []) {
  const models = [...existing];
  return fakeService((c: Call) => {
    const path = c.url.pathname.replace(`/v1.0/myorg/groups/${WS}`, '');
    if (c.method === 'GET' && path === '/datasets') return json({ value: models });
    if (c.method === 'POST' && path === '/datasets') {
      const body = JSON.parse(c.body.toString()) as { name: string };
      models.push({ id: 'ds-1', name: body.name });
      return json({ id: 'ds-1', name: body.name }, 201);
    }
    if (c.method === 'PUT' && /\/tables\/Result$/.test(path)) return json({}, 200);
    if (c.method === 'DELETE' && /\/rows$/.test(path)) return new Response(null, { status: 200 });
    if (c.method === 'POST' && /\/rows$/.test(path)) return json({}, 200);
    return json({ error: { code: 'NotFound' } }, 404);
  });
}

const writer = (svc: { fetch: typeof fetch }) => new PowerBiWriter({ workspaceId: WS, datasetPrefix: 'Metrics', credential: tenantCredential(TENANT), fetchImpl: svc.fetch, sleep: noSleep });

describe('Power BI push model', () => {
  it('creates the model with both tables, then fills Result and appends to Runs', async () => {
    const svc = fakePowerBi();
    const result = sampleResult();
    const receipt = await writer(svc).write(result, sampleLedger(result), ctx());
    expect(svc.calls.map((c) => `${c.method} ${c.url.pathname.split('/').slice(-2).join('/')}${c.url.search}`)).toEqual([
      `GET ${WS}/datasets`,
      `POST ${WS}/datasets?defaultRetentionPolicy=None`,
      'DELETE Result/rows',
      'POST Result/rows',
      'POST Runs/rows',
    ]);
    const created = JSON.parse(svc.calls[1]!.body.toString()) as { name: string; defaultMode: string; tables: Array<{ name: string; columns: Array<{ name: string; dataType: string }> }> };
    expect(created).toMatchObject({ name: 'Metrics support_load', defaultMode: 'Push' });
    expect(created.tables[0]!.columns).toEqual([
      { name: 'Usage tier', dataType: 'String' },
      { name: 'Tickets', dataType: 'Int64' },
      { name: 'per_account', dataType: 'Double' },
      { name: 'Revenue', dataType: 'Decimal' },
      { name: 'active', dataType: 'Boolean' },
      { name: 'day', dataType: 'DateTime' },
      { name: 'updated_at', dataType: 'DateTime' },
    ]);
    const rows = (JSON.parse(svc.calls[3]!.body.toString()) as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows[0]).toEqual({ 'Usage tier': 'free', Tickets: 120, per_account: 1.5, Revenue: 1200.5, active: true, day: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T10:00:00.000Z' });
    const run = (JSON.parse(svc.calls[4]!.body.toString()) as { rows: Array<Record<string, unknown>> }).rows[0]!;
    expect(run).toMatchObject({ run: result.run, status: 'ok', rows: 4, version: 3 });
    expect(receipt).toMatchObject({ kind: 'powerbi', rows: 4 });
    expect(svc.calls.every((c) => c.headers.get('authorization')?.startsWith('Bearer '))).toBe(true);
  });

  it('reuses the model, updates the table definition and posts in batches of 10,000', async () => {
    const svc = fakePowerBi([{ id: 'ds-9', name: 'Metrics support_load' }]);
    const result = { ...sampleResult(), rows: Array.from({ length: 25_001 }, (_, i) => [`t${i}`, i, 0, '1.00', true, '2026-12-01', '2026-12-01T00:00:00.000Z'] as Array<string | number | boolean | null>) };
    await writer(svc).write(result, sampleLedger(result), ctx());
    const posts = svc.calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('Result/rows'));
    expect(posts.map((c) => (JSON.parse(c.body.toString()) as { rows: unknown[] }).rows.length)).toEqual([10_000, 10_000, 5_001]);
    expect(svc.calls.some((c) => c.method === 'PUT' && c.url.pathname.endsWith('/datasets/ds-9/tables/Result'))).toBe(true);
  });

  it('waits out 429 with Retry-After, and fails with the service code only', async () => {
    let n = 0;
    const svc = fakeService((c) => {
      if (c.method === 'GET') return n++ === 0 ? json({}, 429, { 'retry-after': '1' }) : json({ value: [] });
      return json({ error: { code: 'PowerBINotAuthorizedException', message: 'details' } }, 403);
    });
    const result = sampleResult();
    await expect(writer(svc).write(result, sampleLedger(result), ctx())).rejects.toThrow(/powerbi: create model: the service answered 403 PowerBINotAuthorizedException$/);
    expect(n).toBe(2);
  });

  it('reports the token tenant and refuses more than 75 columns', async () => {
    const w = writer(fakePowerBi());
    expect(await w.tenantId()).toBe(TENANT);
    const wide = { ...sampleResult(), columns: Array.from({ length: 76 }, (_, i) => ({ name: `c${i}`, type: 'BIGINT' })), rows: [] };
    await expect(w.write(wide, sampleLedger(wide), ctx())).rejects.toThrow(/at most 75 columns/);
  });
});
