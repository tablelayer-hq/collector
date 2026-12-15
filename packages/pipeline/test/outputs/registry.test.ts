import { describe, expect, it } from 'vitest';
import { DestinationError, DestinationRegistry, guardedFetch, hostForbidden, outputColumns, outputSlug, type OutputWriter } from '../../src/index.ts';
import { ClientSecretCredential, ManagedIdentityCredential, tokenTenant } from '../../src/outputs/azure/index.ts';
import { OTHER_TENANT, TENANT, ctx, fakeService, fakeToken, json, sampleLedger, sampleResult } from './helpers.ts';

// Rule R12 at the registry: only configured destinations, only kinds this install
// turned on, never a forbidden host or plain http off loopback, and Microsoft-cloud
// writers only into the licence's tenant, all checked before anything is written.

function writer(kind: OutputWriter['kind'], origins: string[], tenant?: string): OutputWriter & { writes: number } {
  const w = {
    kind,
    writes: 0,
    origins: () => origins,
    ...(tenant !== undefined ? { tenantId: async () => tenant } : {}),
    async write() {
      w.writes++;
      return { destination: '', kind, location: 'x', rows: 0 };
    },
  };
  return w;
}

describe('destination registry', () => {
  const result = sampleResult();
  const ledger = sampleLedger(result);

  it('refuses a destination that is not configured', () => {
    expect(() => new DestinationRegistry({}).resolve(['powerbi'])).toThrow(expect.objectContaining({ code: 'not_configured' }));
  });

  it('refuses a kind this install has not turned on, but always allows local', () => {
    const reg = new DestinationRegistry({ bi: writer('powerbi', ['https://api.powerbi.com'], TENANT), local: writer('local', []) }, { enabledKinds: ['blob'], licenceTenantId: TENANT });
    expect(() => reg.resolve(['bi'])).toThrow(expect.objectContaining({ code: 'disabled' }));
    expect(reg.resolve(['local'])).toHaveLength(1);
  });

  it('refuses a writer aimed at the control plane or the product domain, and plain http off loopback', () => {
    const forbiddenHosts = ['api.example-control.test', 'product.test'];
    const reg = new DestinationRegistry(
      {
        cp: writer('blob', ['https://api.example-control.test']),
        sub: writer('blob', ['https://results.eu.product.test:8443']),
        db: writer('sql', ['postgres://api.example-control.test:5432']),
        plain: writer('blob', ['http://storage.internal.test']),
        emulator: writer('blob', ['http://127.0.0.1:10000']),
      },
      { forbiddenHosts },
    );
    for (const name of ['cp', 'sub', 'db']) expect(() => reg.resolve([name])).toThrow(expect.objectContaining({ code: 'not_allowed' }));
    expect(() => reg.resolve(['plain'])).toThrow(/plain http/);
    expect(reg.resolve(['emulator'])).toHaveLength(1);
    expect(hostForbidden('notproduct.test', forbiddenHosts)).toBe(false);
  });

  it('refuses every destination before writing any when one token is for another tenant', async () => {
    const good = writer('blob', ['https://acct.blob.core.windows.net'], TENANT);
    const bad = writer('powerbi', ['https://api.powerbi.com'], OTHER_TENANT);
    const reg = new DestinationRegistry({ good, bad }, { licenceTenantId: TENANT.toUpperCase() });
    await expect(reg.writeAll(['good', 'bad'], result, ledger, ctx())).rejects.toMatchObject({ code: 'tenant_mismatch' });
    expect(good.writes + bad.writes).toBe(0);
    // No licence tenant: a Microsoft-cloud writer is refused, not waved through.
    await expect(new DestinationRegistry({ good }).writeAll(['good'], result, ledger, ctx())).rejects.toMatchObject({ code: 'tenant_mismatch' });
    // A token without a tid claim is refused too.
    await expect(new DestinationRegistry({ x: writer('fabric', ['https://api.fabric.microsoft.com'], '') }, { licenceTenantId: TENANT }).writeAll(['x'], result, ledger, ctx())).rejects.toBeInstanceOf(DestinationError);
    const receipts = await reg.writeAll(['good'], result, ledger, ctx());
    expect(receipts).toEqual([{ destination: 'good', kind: 'blob', location: 'x', rows: 0 }]);
  });
});

describe('writer egress guard', () => {
  it('sends only to its own origins and never follows a redirect', async () => {
    const svc = fakeService((c) => (c.url.pathname === '/moved' ? new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/x' } }) : json({})));
    const f = guardedFetch(['https://api.powerbi.com'], svc.fetch);
    await expect(f('https://api.powerbi.com/ok', { method: 'POST', body: 'x' })).resolves.toBeInstanceOf(Response);
    await expect(f('https://api.example-control.test/v1/results', { method: 'POST', body: 'x' })).rejects.toThrow(/not this destination's host/);
    await expect(f('https://api.powerbi.com/moved')).rejects.toThrow(/redirect/);
    expect(svc.calls.map((c) => c.url.host)).toEqual(['api.powerbi.com', 'api.powerbi.com']);
    await expect(guardedFetch(['http://storage.test'])('http://storage.test/x')).rejects.toThrow(/plain http/);
  });
});

describe('Azure tokens', () => {
  it('reads the tenant from a token', () => {
    expect(tokenTenant(fakeToken(TENANT.toUpperCase()))).toBe(TENANT);
    expect(tokenTenant('opaque')).toBeNull();
    expect(tokenTenant('a.%%%.c')).toBeNull();
  });

  it('gets managed identity tokens from the Container Apps endpoint, cached per resource', async () => {
    const svc = fakeService((c) => json({ access_token: fakeToken(TENANT, c.url.searchParams.get('resource')!), expires_on: String(Math.floor(Date.now() / 1000) + 3600) }));
    const cred = new ManagedIdentityCredential({ endpoint: 'http://localhost:42356/msi/token', header: 'h1', clientId: 'cid', fetchImpl: svc.fetch });
    await cred.getToken('https://storage.azure.com/');
    await cred.getToken('https://storage.azure.com/');
    await cred.getToken('https://analysis.windows.net/powerbi/api');
    expect(svc.calls).toHaveLength(2);
    expect(svc.calls[0]!.headers.get('x-identity-header')).toBe('h1');
    expect(svc.calls[0]!.url.searchParams.get('client_id')).toBe('cid');
  });

  it('gets app registration tokens with the client credentials grant', async () => {
    const svc = fakeService(() => json({ access_token: fakeToken(TENANT), expires_in: 3599 }));
    const cred = new ClientSecretCredential({ tenantId: TENANT, clientId: 'app', clientSecret: 's3cret', fetchImpl: svc.fetch });
    await cred.getToken('https://graph.microsoft.com');
    expect(svc.calls[0]!.url.href).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    const form = new URLSearchParams(svc.calls[0]!.body.toString());
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: 'client_credentials', scope: 'https://graph.microsoft.com/.default', client_id: 'app' });
  });
});

describe('column rules', () => {
  it('maps DuckDB types and refuses odd column names', () => {
    const cols = outputColumns(sampleResult());
    expect(cols.map((c) => [c.name, c.type])).toEqual([
      ['tier', 'text'], ['tickets', 'integer'], ['per_account', 'double'], ['revenue', 'decimal'], ['active', 'boolean'], ['day', 'date'], ['updated_at', 'timestamp'],
    ]);
    expect(cols[3]).toMatchObject({ precision: 18, scale: 2 });
    expect(cols[0]!.title).toBe('Usage tier');
    expect(() => outputColumns({ ...sampleResult(), columns: [{ name: 'a"; DROP', type: 'VARCHAR' }] })).toThrow(/plain identifier/);
    expect(outputSlug('pl:Support-Load.v2')).toBe('support_load_v2');
  });
});
