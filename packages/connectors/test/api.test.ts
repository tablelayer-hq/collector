import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiConnector, inferFields, loadApiDefinition } from '../src/index.ts';

// A small custom API: customers and invoices, offset-paged, invoices point at customers.
const customers = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, email: `user${i}@example.com`, plan: i % 3 === 0 ? 'pro' : 'free', created: '2026-01-0' + ((i % 9) + 1) }));
const invoices = Array.from({ length: 45 }, (_, i) => ({ id: `in${i}`, customer: `c${i % 30}`, amount: 100 + i, status: i % 2 ? 'paid' : 'open', meta: { region: 'eu' } }));

const spec = {
  id: 'acme',
  name: 'Acme',
  category: 'custom',
  description: 'Test API',
  auth: [{ type: 'bearer' }],
  baseUrl: 'https://api.acme.test',
  streams: {
    customers: { label: 'ACME_CUSTOMER', request: { path: '/customers' }, records: '$.data', id: '$.id', pagination: { type: 'offset', param: 'offset', limitParam: 'limit', limit: 20 } },
    invoices: {
      label: 'ACME_INVOICE',
      request: { path: '/invoices' },
      records: '$.data',
      id: '$.id',
      pagination: { type: 'offset', param: 'offset', limitParam: 'limit', limit: 20 },
      relations: [{ type: 'BILLED_TO', target: 'customers', field: 'customer' }],
    },
  },
};

function fakeFetch(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(`${url.pathname}?${url.searchParams} ${new Headers(init?.headers).get('authorization')}`);
    const rows = url.pathname === '/customers' ? customers : invoices;
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 20);
    return new Response(JSON.stringify({ data: rows.slice(offset, offset + limit) }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

async function specFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'api-spec-'));
  const path = join(dir, 'acme.json');
  await writeFile(path, JSON.stringify(spec));
  return path;
}

describe('ApiConnector', () => {
  it('samples each stream and describes fields, keys and relations', async () => {
    const calls: string[] = [];
    const c = new ApiConnector({ spec: await specFile(), auth: { type: 'bearer', token: 'secret-token' }, sampleRecords: 25, allowPrivateHosts: true, fetch: fakeFetch(calls) });
    const raw = await c.extract({ profile: 'scan', scanAllowed: true });
    expect(raw.namespaces[0]!.path).toEqual(['acme']);
    expect(raw.datasets.map((d) => d.name)).toEqual(['customers', 'invoices']);
    const inv = raw.datasets.find((d) => d.name === 'invoices')!;
    expect(inv.keys.primary).toEqual(['id']);
    expect(inv.keys.foreign).toEqual([{ fields: ['customer'], refNamespace: ['acme'], ref: 'customers', refFields: ['id'] }]);
    const amount = inv.fields.find((f) => f.name === 'amount')!;
    expect(amount.logicalType).toBe('integer');
    expect(amount.stats?.quality).toBe('sampled');
    expect(amount.rowCount).toBe(25);
    // Sample bound respected: 25 records means two pages of 20, not all 45.
    expect(calls.filter((x) => x.startsWith('/invoices')).length).toBe(2);
    expect(calls.every((x) => x.endsWith('Bearer secret-token'))).toBe(true);
  });

  it('computes join evidence on sampled keys', async () => {
    const c = new ApiConnector({ spec: await specFile(), auth: { type: 'bearer', token: 't' }, allowPrivateHosts: true, fetch: fakeFetch([]) });
    const ev = await c.joinEvidence({
      left: { dataset: { namespace: ['acme'], name: 'invoices' }, fields: ['customer'] },
      right: { dataset: { namespace: ['acme'], name: 'customers' }, fields: ['id'] },
      sampleSize: 100,
      seed: 1,
    });
    expect(ev.containment).toBe(1);
    expect(ev.targetUniqueness).toBe(1);
    expect(ev.quality).toBe('sampled');
  });

  it('reports a failed connection without throwing', async () => {
    const denied = (async () => new Response('{"error":"nope"}', { status: 401 })) as typeof fetch;
    const c = new ApiConnector({ spec: await specFile(), auth: { type: 'bearer', token: 'bad' }, allowPrivateHosts: true, fetch: denied });
    const report = await c.test();
    expect(report.connected).toBe(false);
  });

  it('runs a built-in connector against another host', async () => {
    const urls: string[] = [];
    const local = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ object: 'list', data: [{ id: 'cus_1', object: 'customer', created: 1767225600, email: 'a@example.test' }], has_more: false }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const def = await loadApiDefinition({ connector: 'stripe', baseUrl: 'http://127.0.0.1:4999/stripe/' });
    expect(def.spec.baseUrl).toBe('http://127.0.0.1:4999/stripe');
    expect(def.spec.auth.some((a) => 'baseUrl' in a)).toBe(false);
    const c = new ApiConnector({ connector: 'stripe', baseUrl: 'http://127.0.0.1:4999/stripe', auth: { type: 'bearer', token: 't' }, streams: ['customers'], allowPrivateHosts: true, fetch: local });
    const raw = await c.extract({ profile: 'scan', scanAllowed: true });
    expect(raw.datasets.map((d) => d.name)).toEqual(['customers']);
    expect(urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:4999\/stripe\/v1\/customers\?/);
  });

  it('loads a built-in connector by id', async () => {
    const c = new ApiConnector({ connector: 'stripe', auth: { type: 'bearer', token: 't' }, fetch: fakeFetch([]) });
    await expect(c.extract({ profile: 'catalog', scanAllowed: false, include: [['nothing']] })).resolves.toMatchObject({ namespaces: [{ path: ['stripe'] }], datasets: [] });
  });
});

describe('inferFields', () => {
  it('infers types, widens mixed values and withholds values unless asked', () => {
    const { fields } = inferFields([{ a: 1, b: '2026-01-01', c: { d: 'x' } }, { a: 1.5, b: '2026-01-02T10:00:00Z', c: { d: null } }], false);
    expect(Object.fromEntries(fields.map((f) => [f.name, f.logicalType]))).toEqual({ a: 'number', b: 'timestamp', 'c.d': 'string' });
    expect(fields.every((f) => f.topValues === undefined && f.samples === undefined)).toBe(true);
    expect(fields.find((f) => f.name === 'c.d')!.nullable).toBe(true);
  });
});
