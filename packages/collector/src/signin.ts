import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { authorizeUrl, createPkcePair, exchangeCode, oauth2Of, parseConnectorSpec, type Credentials } from '@ctx/connector-kit';
import { loadApiDefinition } from '@ctx/connectors';
import type { SourceConfig } from './config.ts';
import type { CredentialStore } from './state.ts';

// `auth <source>`: browser sign-in with the customer's own OAuth app. The
// redirect comes back to a listener on 127.0.0.1 only, the state and PKCE verifier
// are checked, and the tokens go to the collector's credential store. Nothing
// passes through the server.

type ApiSource = Extract<SourceConfig, { kind: 'api' }>;

export interface SignInOptions {
  /** Opens the URL in a browser; the URL is printed either way. */
  open?: (url: string) => void;
  log: (line: string) => void;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:15vh auto;max-width:32rem;padding:0 1rem"><h1 style="font-size:1.25rem">${title}</h1><p>${text}</p></body>`;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function signIn(source: ApiSource, store: CredentialStore, opts: SignInOptions): Promise<Credentials> {
  const auth = source.auth;
  if (auth.type !== 'oauth2' || !auth.clientId || !auth.clientSecret) throw new Error(`${source.id}: auth needs type oauth2 with clientId and clientSecret`);
  const def = await loadApiDefinition({ ...(source.connector ? { connector: source.connector } : {}), ...(source.spec ? { spec: source.spec } : {}), ...(source.baseUrl ? { baseUrl: source.baseUrl } : {}) });
  const spec = parseConnectorSpec(def.spec);
  if (!oauth2Of(spec)) throw new Error(`${source.id}: connector ${spec.id} has no OAuth 2.0 sign-in`);
  const redirectUri = `http://127.0.0.1:${auth.redirectPort}/callback`;
  const state = randomBytes(24).toString('base64url');
  const pkce = createPkcePair();
  const url = authorizeUrl(spec, { clientId: auth.clientId, redirectUri, state, codeChallenge: pkce.challenge, config: source.config });

  let server: Server | undefined;
  const callback = new Promise<URLSearchParams>((resolve, reject) => {
    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', redirectUri);
      if (u.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const p = u.searchParams;
      const fail = (text: string) => {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(page('Sign-in failed', escape(text)));
        reject(new Error(text));
      };
      if (p.get('state') !== state) return fail('The sign-in answer does not match this request. Start again from the terminal.');
      if (p.get('error')) return fail(`${p.get('error')}: ${p.get('error_description') ?? ''}`.trim());
      if (!p.get('code')) return fail('The provider sent no authorization code.');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page('Signed in', 'The collector has the tokens. You can close this tab.'));
      resolve(p);
    });
    server.on('error', (err: NodeJS.ErrnoException) => reject(err.code === 'EADDRINUSE' ? new Error(`port ${auth.redirectPort} is in use; set auth.redirectPort to a free port and add its redirect URL to the OAuth app`) : err));
    server.listen(auth.redirectPort, '127.0.0.1');
  });
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no sign-in within the time limit; run the command again')), opts.timeoutMs ?? 300_000).unref());

  try {
    opts.log(`Redirect URL to register in the OAuth app: ${redirectUri}`);
    opts.log(`Open this URL to sign in to ${spec.name}:\n\n  ${url}\n`);
    opts.open?.(url);
    const params = await Promise.race([callback, timeout]);
    const credentials = await exchangeCode(spec, {
      client: { clientId: auth.clientId, clientSecret: auth.clientSecret },
      code: params.get('code')!,
      redirectUri,
      codeVerifier: pkce.verifier,
      config: source.config,
      callbackParams: Object.fromEntries(params),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    await store.save(source.id, credentials);
    return credentials;
  } finally {
    server?.close();
    server?.closeAllConnections();
  }
}
