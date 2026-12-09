import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiConnector } from '@ctx/connectors';
import { CollectorConfig } from '../src/config.ts';
import { signIn } from '../src/signin.ts';
import { CredentialStore } from '../src/state.ts';

// `auth <source>`: browser sign-in with the customer's OAuth app, against a fake
// provider; the "browser" follows the authorize URL's redirect itself.

const spec = {
  id: 'acme',
  name: 'Acme CRM',
  category: 'crm',
  description: 'test',
  baseUrl: 'https://api.acme.test',
  auth: [{ type: 'oauth2', authorizeUrl: 'https://acme.test/authorize', tokenUrl: 'https://acme.test/token', scopes: ['read'] }],
  test: { request: { path: '/me' } },
  streams: { contacts: { label: 'Contact', request: { path: '/contacts' }, records: '$.data', id: '$.id' } },
};

let dir: string;
let port = 18_700 + Math.floor(Math.random() * 500);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'signin-'));
  await writeFile(join(dir, 'acme.json'), JSON.stringify(spec));
  port++;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const source = () =>
  CollectorConfig.parse({ sources: [{ id: 'crm', kind: 'api', spec: join(dir, 'acme.json'), auth: { type: 'oauth2', clientId: 'app', clientSecret: 'shh', redirectPort: port } }] }).sources[0] as Extract<CollectorConfig['sources'][number], { kind: 'api' }>;

function provider(log: { forms: URLSearchParams[] }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === 'https://acme.test/token') {
      const form = new URLSearchParams(String(init?.body));
      log.forms.push(form);
      const refreshed = form.get('grant_type') === 'refresh_token';
      return new Response(JSON.stringify({ access_token: refreshed ? 'at-2' : 'at-1', refresh_token: 'rt-1', expires_in: refreshed ? 3600 : 1 }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/me') return new Response(JSON.stringify({ id: 'u1' }), { headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

describe('collector auth', () => {
  it('catches the redirect on 127.0.0.1, checks state and PKCE, and keeps the tokens in the state directory', async () => {
    const log = { forms: [] as URLSearchParams[] };
    const store = new CredentialStore(dir);
    let browser: Promise<Response> | undefined;
    const creds = await signIn(source(), store, {
      log: () => undefined,
      fetch: provider(log),
      open: (url) => {
        const u = new URL(url);
        expect(u.origin + u.pathname).toBe('https://acme.test/authorize');
        expect(u.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${port}/callback`);
        expect(u.searchParams.get('code_challenge_method')).toBe('S256');
        browser = fetch(`http://127.0.0.1:${port}/callback?code=c0de&state=${u.searchParams.get('state')}`);
      },
    });
    expect((await browser!).status).toBe(200);
    expect(creds).toMatchObject({ type: 'oauth2', accessToken: 'at-1', refreshToken: 'rt-1' });
    expect(log.forms[0]!.get('code')).toBe('c0de');
    expect(log.forms[0]!.get('code_verifier')).toMatch(/^[\w-]{43}$/);
    expect(await store.load('crm')).toMatchObject({ accessToken: 'at-1' });
    expect((await stat(join(dir, 'credentials', 'crm.json'))).mode & 0o777).toBe(0o600);
  });

  it('refuses a redirect with the wrong state', async () => {
    let browser: Promise<Response> | undefined;
    await expect(
      signIn(source(), new CredentialStore(dir), {
        log: () => undefined,
        fetch: provider({ forms: [] }),
        open: () => {
          browser = fetch(`http://127.0.0.1:${port}/callback?code=c0de&state=forged`);
        },
      }),
    ).rejects.toThrow(/does not match/);
    expect((await browser!).status).toBe(400);
    expect(await new CredentialStore(dir).load('crm')).toBeNull();
  });

  it('refreshes an expired token through the OAuth app and stores the new one', async () => {
    const store = new CredentialStore(dir);
    await store.save('crm', { type: 'oauth2', accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: new Date(Date.now() - 1000).toISOString() });
    const log = { forms: [] as URLSearchParams[] };
    const c = new ApiConnector({
      spec: join(dir, 'acme.json'),
      auth: { type: 'none' },
      fetch: provider(log),
      allowPrivateHosts: true, // the fake host does not resolve
      oauth: { client: { clientId: 'app', clientSecret: 'shh' }, signIn: 'auth crm', load: () => store.load('crm'), save: (x) => store.save('crm', x) },
    });
    expect((await c.test()).connected).toBe(true);
    expect(log.forms[0]!.get('grant_type')).toBe('refresh_token');
    expect(JSON.parse(await readFile(join(dir, 'credentials', 'crm.json'), 'utf8'))).toMatchObject({ accessToken: 'at-2' });
  });

  it('tells you to sign in when there are no tokens yet', async () => {
    const c = new ApiConnector({ spec: join(dir, 'acme.json'), auth: { type: 'none' }, oauth: { client: { clientId: 'a', clientSecret: 'b' }, signIn: '`collector auth crm`', load: async () => null, save: async () => undefined } });
    expect(await c.test()).toMatchObject({ connected: false, errorClass: 'permission' });
  });
});
