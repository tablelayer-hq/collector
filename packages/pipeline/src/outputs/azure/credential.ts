import { readFile } from 'node:fs/promises';

// Azure tokens for the Microsoft-cloud result destinations (Blob, Azure SQL, Power BI,
// Fabric, SharePoint). The same thin client as the platform's tenant mode: no SDK, every
// call through `fetch`, so the destination's origin guard sees it. In an install the
// collector runs with a managed identity, and tokens come from the platform's identity
// endpoint; an app registration's client secret is the fallback for Power BI and
// SharePoint, where the customer's app registration holds the grants.

type RawEnv = Record<string, string | undefined>;

export const STORAGE_RESOURCE = 'https://storage.azure.com/';
export const COGNITIVE_RESOURCE = 'https://cognitiveservices.azure.com/';
export const ARM_RESOURCE = 'https://management.azure.com/';
export const SQL_RESOURCE = 'https://database.windows.net/';
export const POWERBI_RESOURCE = 'https://analysis.windows.net/powerbi/api';
export const FABRIC_RESOURCE = 'https://api.fabric.microsoft.com';
export const GRAPH_RESOURCE = 'https://graph.microsoft.com';

/** A bearer token for one resource (an audience such as https://storage.azure.com/). */
export interface TokenCredential {
  readonly kind: string;
  getToken(resource: string): Promise<string>;
}

interface Cached {
  token: string;
  /** Epoch ms when the token stops being used (5 minutes before it expires). */
  refreshAt: number;
}

const REFRESH_MARGIN_MS = 5 * 60_000;

/** Token cache per resource; one request in flight per resource. */
abstract class CachingCredential implements TokenCredential {
  abstract readonly kind: string;
  private readonly cache = new Map<string, Promise<Cached>>();
  protected readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async getToken(resource: string): Promise<string> {
    const hit = this.cache.get(resource);
    if (hit) {
      const c = await hit.catch(() => null);
      if (c && c.refreshAt > this.now()) return c.token;
    }
    const p = this.fetchToken(resource).then(({ token, expiresAt }) => ({ token, refreshAt: expiresAt - REFRESH_MARGIN_MS }));
    this.cache.set(resource, p);
    p.catch(() => this.cache.delete(resource));
    return (await p).token;
  }

  protected abstract fetchToken(resource: string): Promise<{ token: string; expiresAt: number }>;
}

export class AzureAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AzureAuthError';
  }
}

async function tokenResponse(res: Response, from: string): Promise<{ access_token: string; expires_on?: string | number; expires_in?: string | number }> {
  const text = await res.text();
  // Identity endpoints answer errors as JSON with error/error_description; neither carries a secret.
  if (!res.ok) throw new AzureAuthError(`${from} answered ${res.status}: ${text.slice(0, 300)}`);
  let json: { access_token?: unknown; expires_on?: string | number; expires_in?: string | number };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new AzureAuthError(`${from} did not answer JSON`);
  }
  if (typeof json.access_token !== 'string' || !json.access_token) throw new AzureAuthError(`${from} answered without an access token`);
  return json as { access_token: string; expires_on?: string | number; expires_in?: string | number };
}

const expiryOf = (body: { expires_on?: string | number; expires_in?: string | number }, now: number) => {
  if (body.expires_on !== undefined && Number.isFinite(Number(body.expires_on))) return Number(body.expires_on) * 1000;
  if (body.expires_in !== undefined && Number.isFinite(Number(body.expires_in))) return now + Number(body.expires_in) * 1000;
  return now + 10 * 60_000;
};

/**
 * Managed identity: the Container Apps / App Service identity endpoint
 * (IDENTITY_ENDPOINT with IDENTITY_HEADER), else the VM instance metadata service.
 * A user-assigned identity is picked by its client id (AZURE_CLIENT_ID).
 */
export class ManagedIdentityCredential extends CachingCredential {
  readonly kind = 'managed_identity';
  private readonly opts: { endpoint?: string | undefined; header?: string | undefined; clientId?: string | undefined; fetchImpl: typeof fetch };
  constructor(opts: { endpoint?: string | undefined; header?: string | undefined; clientId?: string | undefined; fetchImpl?: typeof fetch; now?: () => number } = {}) {
    super(opts.now);
    this.opts = { endpoint: opts.endpoint, header: opts.header, clientId: opts.clientId, fetchImpl: opts.fetchImpl ?? ((...a) => fetch(...a)) };
  }

  /** Host the token requests go to, for the egress allowlist. */
  get endpointHost(): string {
    return this.opts.endpoint ? new URL(this.opts.endpoint).host : IMDS_HOST;
  }

  protected async fetchToken(resource: string) {
    const now = this.now();
    if (this.opts.endpoint) {
      if (!this.opts.header) throw new AzureAuthError('IDENTITY_ENDPOINT is set without IDENTITY_HEADER');
      const url = new URL(this.opts.endpoint);
      url.searchParams.set('resource', resource);
      url.searchParams.set('api-version', '2019-08-01');
      if (this.opts.clientId) url.searchParams.set('client_id', this.opts.clientId);
      const res = await this.opts.fetchImpl(url, { headers: { 'x-identity-header': this.opts.header }, signal: AbortSignal.timeout(10_000) });
      const body = await tokenResponse(res, 'the managed identity endpoint');
      return { token: body.access_token, expiresAt: expiryOf(body, now) };
    }
    const url = new URL(`http://${IMDS_HOST}/metadata/identity/oauth2/token`);
    url.searchParams.set('api-version', '2018-02-01');
    url.searchParams.set('resource', resource);
    if (this.opts.clientId) url.searchParams.set('client_id', this.opts.clientId);
    const res = await this.opts.fetchImpl(url, { headers: { metadata: 'true' }, signal: AbortSignal.timeout(10_000) });
    const body = await tokenResponse(res, 'the instance metadata service');
    return { token: body.access_token, expiresAt: expiryOf(body, now) };
  }
}

export const IMDS_HOST = '169.254.169.254';

/**
 * Workload identity (AKS, or a federated credential): the projected service account
 * token in AZURE_FEDERATED_TOKEN_FILE is exchanged at Entra for an access token.
 */
export class WorkloadIdentityCredential extends CachingCredential {
  readonly kind = 'workload_identity';
  private readonly opts: { tenantId: string; clientId: string; tokenFile: string; authorityHost: string; fetchImpl: typeof fetch };
  constructor(opts: { tenantId: string; clientId: string; tokenFile: string; authorityHost?: string | undefined; fetchImpl?: typeof fetch; now?: () => number }) {
    super(opts.now);
    this.opts = { tenantId: opts.tenantId, clientId: opts.clientId, tokenFile: opts.tokenFile, authorityHost: (opts.authorityHost || 'https://login.microsoftonline.com/').replace(/\/?$/, '/'), fetchImpl: opts.fetchImpl ?? ((...a) => fetch(...a)) };
  }

  get endpointHost(): string {
    return new URL(this.opts.authorityHost).host;
  }

  protected async fetchToken(resource: string) {
    const now = this.now();
    // The file is rotated by the platform; read it for every exchange.
    const assertion = (await readFile(this.opts.tokenFile, 'utf8')).trim();
    const res = await this.opts.fetchImpl(`${this.opts.authorityHost}${encodeURIComponent(this.opts.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.opts.clientId,
        scope: `${resource.replace(/\/+$/, '')}/.default`,
        grant_type: 'client_credentials',
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: assertion,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await tokenResponse(res, 'Entra ID');
    return { token: body.access_token, expiresAt: expiryOf(body, now) };
  }
}

/** An app registration (service principal) with a client secret: the client credentials grant at Entra. */
export class ClientSecretCredential extends CachingCredential {
  readonly kind = 'client_secret';
  private readonly opts: { tenantId: string; clientId: string; clientSecret: string; authorityHost: string; fetchImpl: typeof fetch };
  constructor(opts: { tenantId: string; clientId: string; clientSecret: string; authorityHost?: string | undefined; fetchImpl?: typeof fetch; now?: () => number }) {
    super(opts.now);
    this.opts = { tenantId: opts.tenantId, clientId: opts.clientId, clientSecret: opts.clientSecret, authorityHost: (opts.authorityHost || 'https://login.microsoftonline.com/').replace(/\/?$/, '/'), fetchImpl: opts.fetchImpl ?? ((...a) => fetch(...a)) };
  }

  get endpointHost(): string {
    return new URL(this.opts.authorityHost).host;
  }

  protected async fetchToken(resource: string) {
    const now = this.now();
    const res = await this.opts.fetchImpl(`${this.opts.authorityHost}${encodeURIComponent(this.opts.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.opts.clientId, client_secret: this.opts.clientSecret, scope: `${resource.replace(/\/+$/, '')}/.default`, grant_type: 'client_credentials' }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await tokenResponse(res, 'Entra ID');
    return { token: body.access_token, expiresAt: expiryOf(body, now) };
  }
}

/**
 * The tenant an Entra access token was issued in (its `tid` claim), or null when the
 * token is not a JWT with one. Read without verifying the signature: the token comes
 * straight from the identity endpoint, and the resource checks the signature itself.
 */
export function tokenTenant(token: string): string | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { tid?: unknown };
    return typeof claims.tid === 'string' && claims.tid ? claims.tid.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** A fixed token, for tests and local emulators. */
export class StaticTokenCredential implements TokenCredential {
  readonly kind = 'static';
  private readonly token: string;
  constructor(token: string) {
    this.token = token;
  }
  async getToken(): Promise<string> {
    return this.token;
  }
}

/**
 * The credential the environment describes: workload identity when its token file
 * is set, else the managed identity (Container Apps sets IDENTITY_ENDPOINT; on a VM
 * the metadata service answers). AZURE_CLIENT_ID picks a user-assigned identity.
 */
export function credentialFromEnv(env: RawEnv, opts: { fetchImpl?: typeof fetch } = {}): ManagedIdentityCredential | WorkloadIdentityCredential {
  if (env['AZURE_FEDERATED_TOKEN_FILE']) {
    if (!env['AZURE_TENANT_ID'] || !env['AZURE_CLIENT_ID']) throw new Error('AZURE_FEDERATED_TOKEN_FILE needs AZURE_TENANT_ID and AZURE_CLIENT_ID');
    return new WorkloadIdentityCredential({ tenantId: env['AZURE_TENANT_ID'], clientId: env['AZURE_CLIENT_ID'], tokenFile: env['AZURE_FEDERATED_TOKEN_FILE'], authorityHost: env['AZURE_AUTHORITY_HOST'], ...opts });
  }
  return new ManagedIdentityCredential({ endpoint: env['IDENTITY_ENDPOINT'] || env['MSI_ENDPOINT'], header: env['IDENTITY_HEADER'] || env['MSI_SECRET'], clientId: env['AZURE_CLIENT_ID'], ...opts });
}
