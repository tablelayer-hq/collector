import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, signPipeline, type PipelineInput } from '@ctx/protocol';
import { recordedSources } from '@ctx/pipeline';
import { CollectorConfig } from '../src/config.ts';
import { destinationWriter, destinations, executePipelineTask, runCollectorPipeline } from '../src/index.ts';
import { loadBrand } from '@ctx/brand';

// R12 leak tests for the result destinations (A3b): a run with Blob, Power BI,
// SharePoint and Excel destinations sends canary values only to the hosts those
// destinations were configured with, never to the control plane, and never in a token
// request; a token for another tenant, a destination on the control plane's host and a
// kind that is turned off are refused before any source is read.

const CANARY = 'canary-d41c07';
const TENANT = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-8888-7777-6666-555555555555';
const SERVER = 'https://api.control.example';
const IDENTITY = 'http://127.0.0.1:42356/msi/token';
const keys = generateKeyPair();

const rows = [
  { id: `${CANARY}-1`, status: 'active' },
  { id: `${CANARY}-2`, status: 'active' },
];
let reads = 0;
const recorded = recordedSources({ streams: { 'src.charges': { pages: [rows] } } });
const sources = { ...recorded, readStream: (...a: Parameters<typeof recorded.readStream>) => (reads++, recorded.readStream(...a)) };

const pipeline = (dests: string[]): PipelineInput =>
  signPipeline(
    {
      protocol: 'ctx.pipeline/1',
      id: 'pl:leak_dest',
      version: 1,
      sources: { src: { kind: 'api', connector: 'stripe' } },
      steps: [
        { id: 'charges', op: 'fetch', source: 'src', stream: 'charges', columns: { '$.id': { name: 'id', type: 'text' }, '$.status': { name: 'status', type: 'text' } } },
        { id: 'report', op: 'report', input: 'charges', columns: ['id', 'status'] },
      ],
      output: { step: 'report', destinations: dests },
    } as PipelineInput,
    keys.privateKeyPem,
  );

const config = (extra: Record<string, unknown> = {}) =>
  CollectorConfig.parse({
    server: { url: SERVER, token: 't' },
    sources: [{ id: 'src', kind: 'api', connector: 'stripe', auth: { type: 'bearer', token: 't' } }],
    pipelines: {
      trustedKeys: [keys.publicKey],
      licenceTenantId: TENANT,
      writers: { blob: true, powerbi: true, sharepoint: true, excel: true },
      destinations: {
        lake: { kind: 'blob', accountUrl: 'https://custacct.blob.core.windows.net', container: 'results', formats: ['csv'] },
        bi: { kind: 'powerbi', workspaceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
        drop: { kind: 'sharepoint', siteId: 'cust.sharepoint.com,1,2', folder: 'Metrics' },
        xl: { kind: 'excel' },
        ...extra,
      },
    },
  });

const token = (tid: string) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ tid })).toString('base64url')}.x`;

interface Sent {
  origin: string;
  body: string;
}
let sent: Sent[] = [];
let tokenTenant = TENANT;

function fakeNetwork() {
  return vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = init.body === undefined || init.body === null ? '' : typeof init.body === 'string' ? init.body : Buffer.from(init.body as Uint8Array).toString('latin1');
    sent.push({ origin: url.origin, body: `${url.href} ${body}` });
    if (`${url.origin}${url.pathname}` === IDENTITY) return Response.json({ access_token: token(tokenTenant), expires_in: 3600 });
    if (url.host.endsWith('.blob.core.windows.net')) return new Response(null, { status: 201 });
    if (url.host === 'api.powerbi.com') return url.pathname.endsWith('/datasets') && (init.method ?? 'GET') === 'GET' ? Response.json({ value: [] }) : Response.json({ id: 'ds-1' });
    if (url.host === 'graph.microsoft.com') return Response.json({ webUrl: 'https://cust.sharepoint.com/x.xlsx' }, { status: 201 });
    return new Response('{}', { status: 200 });
  });
}

let dir = '';
const logged: string[] = [];
const original = { log: console.log, error: console.error, warn: console.warn };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dest-leaks-'));
  for (const k of ['log', 'error', 'warn'] as const) console[k] = (...a: unknown[]) => logged.push(a.map(String).join(' '));
});
afterAll(async () => {
  Object.assign(console, original);
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  sent = [];
  reads = 0;
  tokenTenant = TENANT;
});

function stub() {
  vi.stubGlobal('fetch', fakeNetwork());
  vi.stubEnv('IDENTITY_ENDPOINT', IDENTITY);
  vi.stubEnv('IDENTITY_HEADER', 'h');
}

describe('result destinations (R12)', () => {
  it('sends values only to the configured in-tenant hosts', async () => {
    stub();
    const report = await runCollectorPipeline(pipeline(['lake', 'bi', 'drop', 'xl']), { config: config(), stateDir: dir, sources });
    expect(report.receipts.map((r) => r.destination)).toEqual(['lake', 'bi', 'drop', 'xl']);
    const allowed = destinations(config(), dir).allowedOrigins();
    expect(allowed.sort()).toEqual(['https://api.powerbi.com', 'https://custacct.blob.core.windows.net', 'https://graph.microsoft.com']);
    const withValues = sent.filter((s) => s.body.includes(CANARY) || s.body.includes('d41c07'));
    // The CSV and the Power BI rows carry the canary in clear; the workbook is compressed.
    expect(new Set(withValues.map((s) => s.origin))).toEqual(new Set(['https://custacct.blob.core.windows.net', 'https://api.powerbi.com']));
    expect(sent.some((s) => s.origin === 'https://graph.microsoft.com')).toBe(true);
    for (const s of sent) expect([...allowed, 'http://127.0.0.1:42356']).toContain(s.origin);
    expect(sent.filter((s) => s.origin === SERVER)).toEqual([]);
    expect(sent.filter((s) => s.origin === 'http://127.0.0.1:42356').every((s) => !s.body.includes(CANARY))).toBe(true);
    expect(JSON.stringify(report.ledger)).not.toContain(CANARY);
    expect(logged.join('\n')).not.toContain(CANARY);
  });

  it('refuses a token for another tenant before reading any source', async () => {
    stub();
    tokenTenant = OTHER;
    await expect(runCollectorPipeline(pipeline(['lake']), { config: config(), stateDir: dir, sources })).rejects.toMatchObject({ code: 'tenant_mismatch' });
    expect(reads).toBe(0);
    expect(sent.every((s) => s.origin === 'http://127.0.0.1:42356')).toBe(true);
    const task = await executePipelineTask({ pipeline: pipeline(['bi']) }, { config: config(), stateDir: dir, sources });
    expect(task).toMatchObject({ status: 'error', error: { code: 'destination_tenant_mismatch' } });
  });

  it('refuses a destination on the control plane host, before reading any source', async () => {
    stub();
    const cfg = config({ home: { kind: 'blob', accountUrl: 'https://api.control.example/acct', container: 'results' } });
    await expect(runCollectorPipeline(pipeline(['home']), { config: cfg, stateDir: dir, sources })).rejects.toMatchObject({ code: 'not_allowed' });
    expect(reads).toBe(0);
    expect(sent).toEqual([]);
  });

  it('refuses a kind that is turned off when the config loads', () => {
    expect(() =>
      CollectorConfig.parse({
        sources: [{ id: 'src', kind: 'api', connector: 'stripe', auth: { type: 'bearer', token: 't' } }],
        pipelines: { destinations: { wh: { kind: 'sql', dialect: 'postgres', connection: 'postgres://w@db.cust.internal/app' } } },
      }),
    ).toThrow(/sql destinations are off; set pipelines.writers.sql: true/);
  });

  it('refuses a Microsoft-cloud destination when the install has no licence tenant', async () => {
    stub();
    const cfg = config();
    delete (cfg.pipelines as { licenceTenantId?: string }).licenceTenantId;
    await expect(runCollectorPipeline(pipeline(['bi']), { config: cfg, stateDir: dir, sources })).rejects.toMatchObject({ code: 'tenant_mismatch' });
    expect(reads).toBe(0);
  });

  it('builds a writer for every kind, with defaults from the brand', () => {
    const slug = loadBrand().productName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const cfg = CollectorConfig.parse({
      sources: [{ id: 'src', kind: 'api', connector: 'stripe', auth: { type: 'bearer', token: 't' } }],
      pipelines: {
        writers: { sql: true, fabric: true },
        destinations: {
          pg: { kind: 'sql', dialect: 'postgres', connection: 'postgres://w:p@db.cust.internal:6432/app' },
          ms: { kind: 'sql', dialect: 'sqlserver', host: 'cust.database.windows.net', database: 'app', auth: { type: 'managedIdentity' } },
          fw: { kind: 'sql', dialect: 'fabric', host: 'x.datawarehouse.fabric.microsoft.com', database: 'wh', auth: { type: 'sql', user: 'u', password: 'p' } },
          lh: { kind: 'fabric', workspaceId: '0a0a0a0a-1111-2222-3333-444444444444', lakehouseId: '0b0b0b0b-1111-2222-3333-444444444444' },
        },
      },
    });
    const w = Object.fromEntries(Object.entries(cfg.pipelines.destinations).map(([n, d]) => [n, destinationWriter(d, dir, { IDENTITY_ENDPOINT: IDENTITY, IDENTITY_HEADER: 'h' })]));
    expect(w['pg']!.origins()).toEqual(['postgres://db.cust.internal:6432']);
    expect(w['ms']!.origins()).toEqual(['sqlserver://cust.database.windows.net:1433']);
    expect(w['ms']!.tenantId).toBeTypeOf('function');
    expect(w['fw']!.tenantId).toBeUndefined();
    expect(w['lh']!.origins()).toEqual(['https://onelake.dfs.fabric.microsoft.com', 'https://api.fabric.microsoft.com']);
    expect((w['pg'] as unknown as { opts: { schema: string } }).opts.schema).toBe(`${slug}_out`);
  });
});
