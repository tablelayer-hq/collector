import { describe, expect, it } from 'vitest';
import { parseConnectorSpec } from '@ctx/connector-kit';
import { ApiConnector, extraConnectors } from '../src/index.ts';

// SAP S/4HANA through a fake OData V2 gateway: d.results envelopes, $skip/$top
// paging, __metadata and deferred navigation properties, basic auth, sap-client.

const meta = (set: string, key: string) => ({ __metadata: { id: `https://sap.test/${set}(${key})`, uri: `https://sap.test/${set}(${key})`, type: `API.${set}Type` } });
const deferred = (name: string) => ({ [name]: { __deferred: { uri: `https://sap.test/x/${name}` } } });
const customers = Array.from({ length: 12 }, (_, i) => ({ ...meta('A_Customer', `'C${i}'`), Customer: `C${i}`, CustomerName: `Customer ${i}`, Country: i % 2 ? 'DE' : 'FR', CreationDate: '/Date(1700000000000)/', ...deferred('to_CustomerCompany') }));
const orders = Array.from({ length: 30 }, (_, i) => ({ ...meta('A_SalesOrder', `'${5000 + i}'`), SalesOrder: String(5000 + i), SoldToParty: `C${i % 12}`, TotalNetAmount: String(100 + i), TransactionCurrency: 'EUR', OverallSDProcessStatus: i % 3 ? 'C' : 'A', ...deferred('to_Item'), ...deferred('to_Partner') }));
const items = orders.flatMap((o, i) => [10, 20].map((n) => ({ ...meta('A_SalesOrderItem', `SalesOrder='${o.SalesOrder}',SalesOrderItem='${n}'`), SalesOrder: o.SalesOrder, SalesOrderItem: String(n), Material: `M${i % 5}`, NetAmount: '50.00', ...deferred('to_SalesOrder') })));
const sets: Record<string, unknown[]> = { A_Customer: customers, A_SalesOrder: orders, A_SalesOrderItem: items, A_Product: [], A_BusinessPartner: [], A_Supplier: [], A_BillingDocument: [], A_PurchaseOrder: [], A_SupplierInvoice: [] };

function gateway(calls: URL[], headers: Headers[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(url);
    headers.push(new Headers(init?.headers));
    const rows = sets[url.pathname.split('/').pop()!.split('?')[0]!] ?? [];
    const skip = Number(url.searchParams.get('$skip') ?? 0);
    const top = Number(url.searchParams.get('$top') ?? 1000);
    return new Response(JSON.stringify({ d: { results: rows.slice(skip, skip + top) } }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

describe('SAP S/4HANA connector', () => {
  it('is a valid connector spec, grouped as ERP', () => {
    const sap = extraConnectors.find((c) => c.definition.spec.id === 'sap-s4hana')!;
    expect(() => parseConnectorSpec(sap.definition.spec)).not.toThrow();
    expect(sap.group).toBe('ERP');
  });

  it('reads OData entity sets with basic auth and maps relations to foreign keys', async () => {
    const calls: URL[] = [];
    const headers: Headers[] = [];
    const c = new ApiConnector({
      connector: 'sap-s4hana',
      config: { host: 'https://sap.test', client: '100' },
      auth: { type: 'basic', username: 'COMM_USER', password: 'secret' },
      streams: ['customers', 'sales_orders', 'sales_order_items'],
      sampleRecords: 25,
      fetch: gateway(calls, headers),
      allowPrivateHosts: true,
    });
    const raw = await c.extract({ profile: 'catalog', scanAllowed: true });
    expect(raw.namespaces[0]!.path).toEqual(['sap-s4hana']);
    expect(raw.failedNamespaces).toEqual([]);
    const byName = Object.fromEntries(raw.datasets.map((d) => [d.name, d]));
    const fields = (n: string) => byName[n]!.fields.map((f) => f.name);
    expect(fields('sales_orders')).toEqual(expect.arrayContaining(['id', 'sold_to_party', 'total_net_amount', 'overall_sdprocess_status']));
    // Envelope metadata and deferred navigation links are not fields.
    for (const n of ['customers', 'sales_orders', 'sales_order_items']) expect(fields(n).filter((f) => f.includes('metadata') || f.startsWith('to_'))).toEqual([]);
    expect(byName['sales_orders']!.keys.foreign).toEqual([{ fields: ['sold_to_party'], refNamespace: ['sap-s4hana'], ref: 'customers', refFields: ['id'] }]);
    expect(byName['sales_order_items']!.keys.foreign.map((f) => f.ref)).toEqual(['sales_orders', 'products']);
    // Composite keys: the entity URI is the id.
    expect(byName['sales_order_items']!.fields.find((f) => f.name === 'id')!.stats?.distinctCount).toBe(25);
    const orderCalls = calls.filter((u) => u.pathname.endsWith('/API_SALES_ORDER_SRV/A_SalesOrder'));
    expect(orderCalls[0]!.searchParams.get('$skip')).toBe('0');
    expect(orderCalls[0]!.searchParams.get('$top')).toBe('500');
    expect(orderCalls[0]!.searchParams.get('$format')).toBe('json');
    expect(orderCalls[0]!.searchParams.get('sap-client')).toBe('100');
    expect(headers[0]!.get('authorization')).toBe(`Basic ${Buffer.from('COMM_USER:secret').toString('base64')}`);
  });

  it('omits sap-client when not configured and measures order-to-customer overlap', async () => {
    const calls: URL[] = [];
    const c = new ApiConnector({ connector: 'sap-s4hana', config: { host: 'https://sap.test' }, auth: { type: 'basic', username: 'u', password: 'p' }, fetch: gateway(calls, []), allowPrivateHosts: true });
    const ev = await c.joinEvidence({
      left: { dataset: { namespace: ['sap-s4hana'], name: 'sales_orders' }, fields: ['sold_to_party'] },
      right: { dataset: { namespace: ['sap-s4hana'], name: 'customers' }, fields: ['id'] },
      sampleSize: 100,
      seed: 1,
    });
    expect(ev.containment).toBe(1);
    expect(calls.every((u) => !u.searchParams.has('sap-client'))).toBe(true);
  });
});

describe('SAP S/4HANA Cloud with OAuth client credentials', () => {
  it('fetches a token with the communication user as client, renews it after a 401 and sends it as a bearer', async () => {
    const tokens: string[] = [];
    let issued = 0;
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      if (url.pathname === '/sap/bc/sec/oauth2/token') {
        tokens.push(h.get('authorization') ?? '');
        expect(String(init?.body)).toBe('grant_type=client_credentials');
        return new Response(JSON.stringify({ access_token: `tok${++issued}`, expires_in: 3600 }), { headers: { 'content-type': 'application/json' } });
      }
      seen.push(h.get('authorization') ?? '');
      // The first token is revoked on the server side: one 401, then the renewed token works.
      if (h.get('authorization') === 'Bearer tok1') return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ d: { results: [] } }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const c = new ApiConnector({ connector: 'sap-s4hana', config: { host: 'https://my1-api.s4hana.cloud.sap' }, auth: { type: 'oauth2ClientCredentials', clientId: 'COMM_USER', clientSecret: 's3cret' }, fetch: fetchImpl, allowPrivateHosts: true });
    expect((await c.test()).connected).toBe(true);
    expect(tokens).toEqual([`Basic ${Buffer.from('COMM_USER:s3cret').toString('base64')}`, `Basic ${Buffer.from('COMM_USER:s3cret').toString('base64')}`]);
    expect(seen).toEqual(['Bearer tok1', 'Bearer tok2']);
  });
});

describe('SAP Business One connector', () => {
  it('logs in to the Service Layer, sends the session cookies, pages with $skip/$top and logs in again when the session ends', async () => {
    const logins: unknown[] = [];
    const cookies: string[] = [];
    let session = 0;
    const partners = Array.from({ length: 120 }, (_, i) => ({ 'odata.etag': 'W/"1"', CardCode: `C${i}`, CardName: `Partner ${i}`, CardType: 'cCustomer', BPAddresses: [{ City: 'X' }] }));
    const orders = Array.from({ length: 30 }, (_, i) => ({ DocEntry: i + 1, DocNum: 100 + i, CardCode: `C${i % 7}`, DocTotal: 50 + i, DocumentLines: [{ ItemCode: 'A' }] }));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/b1s/v2/Login') {
        logins.push(JSON.parse(String(init?.body)));
        session++;
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', `B1SESSION=s${session}; path=/b1s/v2; HttpOnly`);
        headers.append('set-cookie', 'ROUTEID=.node1; path=/b1s');
        return new Response(JSON.stringify({ SessionId: `s${session}`, SessionTimeout: 30 }), { headers });
      }
      const cookie = new Headers(init?.headers).get('cookie') ?? '';
      cookies.push(cookie);
      expect(new Headers(init?.headers).get('prefer')).toBe('odata.maxpagesize=100');
      // The first session expires after two requests.
      if (cookie.startsWith('B1SESSION=s1') && cookies.length > 2) return new Response(JSON.stringify({ error: { code: '301', message: 'Invalid session' } }), { status: 401 });
      const rows = url.pathname.endsWith('/BusinessPartners') ? partners : url.pathname.endsWith('/Orders') ? orders : [];
      const skip = Number(url.searchParams.get('$skip') ?? 0);
      const top = Number(url.searchParams.get('$top') ?? 20);
      return new Response(JSON.stringify({ value: rows.slice(skip, skip + top) }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const c = new ApiConnector({ connector: 'sap-business-one', config: { host: 'https://b1.internal:50000', company: 'SBODEMOUS' }, auth: { type: 'session', username: 'collector', password: 'pw' }, streams: ['business_partners', 'sales_orders'], sampleRecords: 150, fetch: fetchImpl, allowPrivateHosts: true });
    const raw = await c.extract({ profile: 'catalog', scanAllowed: true });
    expect(logins).toEqual([{ CompanyDB: 'SBODEMOUS', UserName: 'collector', Password: 'pw' }, { CompanyDB: 'SBODEMOUS', UserName: 'collector', Password: 'pw' }]);
    expect(cookies[0]).toBe('B1SESSION=s1; ROUTEID=.node1');
    expect(cookies.at(-1)).toBe('B1SESSION=s2; ROUTEID=.node1');
    const byName = Object.fromEntries(raw.datasets.map((d) => [d.name, d]));
    expect(byName['business_partners']!.rowCount ?? byName['business_partners']!.fields.find((f) => f.name === 'id')!.stats?.distinctCount).toBe(120);
    expect(byName['sales_orders']!.fields.map((f) => f.name)).not.toContain('document_lines');
    expect(byName['sales_orders']!.keys.foreign.map((f) => f.ref)).toEqual(['business_partners']);
  });
});
