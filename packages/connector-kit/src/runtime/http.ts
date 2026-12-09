import { queryOne } from './jsonpath.ts'
import { assertEgressAllowed, type EgressPolicy } from './egress.ts'
import { needsRefresh, refreshCredentials } from './oauth.ts'
import { renderRequired } from './template.ts'

import type { ParsedConnectorSpec } from '../spec.ts'
import type { ConnectionContext, ConnectorHttp, Credentials, HttpRequest, HttpResponse } from '../types.ts'

export class ConnectorHttpError extends Error {
  readonly status: number
  readonly body?: unknown | undefined

  constructor(message: string, status: number, body?: unknown) {
    super(message)
    this.status = status
    this.body = body
    this.name = 'ConnectorHttpError'
  }

  /** Credentials were refused: the connection needs a person to authorize again. */
  get isAuthError() {
    return this.status === 401 || this.status === 403
  }
}

export type HttpOptions = {
  fetch?: typeof fetch | undefined
  egress: EgressPolicy
  userAgent?: string | undefined
  /** Largest response body accepted, in bytes. */
  maxResponseBytes?: number | undefined
  /** Time per request. */
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  sleep?: ((ms: number) => Promise<void>) | undefined
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type AuthApplied = { headers: Record<string, string>; query: Record<string, string> }

function applyAuth(spec: ParsedConnectorSpec, credentials: Credentials): AuthApplied {
  const applied: AuthApplied = { headers: {}, query: {} }
  switch (credentials.type) {
    case 'oauth2': {
      const oauth = spec.auth.find((auth) => auth.type === 'oauth2') as
        | Extract<ParsedConnectorSpec['auth'][number], { type: 'oauth2' }>
        | undefined
      applied.headers[oauth?.header ?? 'Authorization'] = `${oauth?.prefix ?? 'Bearer '}${credentials.accessToken}`
      break
    }
    case 'bearer': {
      const bearer = spec.auth.find((auth) => auth.type === 'bearer') as
        | Extract<ParsedConnectorSpec['auth'][number], { type: 'bearer' }>
        | undefined
      applied.headers[bearer?.header ?? 'Authorization'] = `${bearer?.prefix ?? 'Bearer '}${credentials.token}`
      break
    }
    case 'basic':
      applied.headers.Authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`
      break
    case 'apiKey': {
      const apiKey = spec.auth.find((auth) => auth.type === 'apiKey') as
        | Extract<ParsedConnectorSpec['auth'][number], { type: 'apiKey' }>
        | undefined
      if (!apiKey) {
        throw new Error(`${spec.id} does not accept an API key`)
      }
      const value = `${apiKey.prefix}${credentials.apiKey}`
      if (apiKey.in === 'query') {
        applied.query[apiKey.name] = value
      } else {
        applied.headers[apiKey.name] = value
      }
      break
    }
    case 'oauth2ClientCredentials':
      if (credentials.accessToken) {
        applied.headers.Authorization = `Bearer ${credentials.accessToken}`
      }
      break
    case 'session':
      if (credentials.cookie) {
        applied.headers.Cookie = credentials.cookie
      }
      break
    case 'none':
      break
  }
  return applied
}

type ClientCredentialsAuth = Extract<ParsedConnectorSpec['auth'][number], { type: 'oauth2ClientCredentials' }>
type SessionAuth = Extract<ParsedConnectorSpec['auth'][number], { type: 'session' }>

/** True when a runtime-held token or session is missing or ends within two minutes. */
function expiring(expiresAt: string | undefined): boolean {
  return !expiresAt || new Date(expiresAt).getTime() - 120_000 <= Date.now()
}

function retryAfterMs(headers: Headers, header: string): number | undefined {
  const value = headers.get(header) ?? headers.get('retry-after')
  if (!value) {
    return undefined
  }
  const seconds = Number(value)
  if (Number.isFinite(seconds)) {
    return Math.min(seconds * 1000, 120_000)
  }
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.min(Math.max(0, date - Date.now()), 120_000)
}

/**
 * The connection's HTTP client: auth on every request, token refresh before
 * expiry and once on a 401, a requests-per-second budget, retries with
 * backoff on the spec's retryable statuses, the egress check and a response
 * size cap.
 */
export class SpecHttpClient implements ConnectorHttp {
  readonly baseUrl: string
  private nextSlotAt = 0
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>

  private readonly spec: ParsedConnectorSpec
  private readonly connection: ConnectionContext
  private readonly options: HttpOptions

  constructor(spec: ParsedConnectorSpec, connection: ConnectionContext, options: HttpOptions) {
    this.spec = spec
    this.connection = connection
    this.options = options
    this.fetchImpl = options.fetch ?? fetch
    this.sleep = options.sleep ?? defaultSleep
    const auth = spec.auth.find((candidate) => candidate.type === connection.credentials.type)
    const base = (auth && 'baseUrl' in auth && auth.baseUrl) || spec.baseUrl
    this.baseUrl = renderRequired(base, this.scope(), 'baseUrl').replace(/\/$/, '')
  }

  scope(): Record<string, unknown> {
    const credentials = this.connection.credentials
    return {
      config: this.connection.config,
      credentials: credentials.type === 'oauth2' ? (credentials.extra ?? {}) : {}
    }
  }

  private async throttle() {
    const perSecond = this.spec.rateLimit.requestsPerSecond
    if (!perSecond) {
      return
    }
    const now = Date.now()
    const slot = Math.max(now, this.nextSlotAt)
    this.nextSlotAt = slot + 1000 / perSecond
    if (slot > now) {
      await this.sleep(slot - now)
    }
  }

  /** Client-credentials tokens and session cookies are the runtime's to obtain, before expiry or after a 401. */
  private async obtain(force: boolean): Promise<boolean> {
    const credentials = this.connection.credentials
    if (credentials.type === 'oauth2ClientCredentials' && (force || !credentials.accessToken || expiring(credentials.expiresAt))) {
      const auth = this.spec.auth.find((a): a is ClientCredentialsAuth => a.type === 'oauth2ClientCredentials')
      if (!auth) throw new Error(`${this.spec.id} does not accept OAuth client credentials`)
      const tokenUrl = renderRequired(auth.tokenUrl, this.scope(), 'tokenUrl')
      await assertEgressAllowed(tokenUrl, this.options.egress)
      const form = new URLSearchParams({ grant_type: 'client_credentials' })
      if (auth.scopes.length) form.set('scope', auth.scopes.join(auth.scopeSeparator))
      const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
      if (auth.clientAuth === 'basic') {
        headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(credentials.clientId)}:${encodeURIComponent(credentials.clientSecret)}`).toString('base64')}`
      } else {
        form.set('client_id', credentials.clientId)
        form.set('client_secret', credentials.clientSecret)
      }
      const response = await this.fetchImpl(tokenUrl, { method: 'POST', headers, body: form })
      const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string }
      if (!response.ok || !data.access_token) {
        throw new ConnectorHttpError(`OAuth client credentials token request failed (${response.status}): ${data.error_description ?? data.error ?? 'no access token'}`, response.status || 401)
      }
      this.connection.credentials = { ...credentials, accessToken: data.access_token, expiresAt: new Date(Date.now() + (Number(data.expires_in) || 3600) * 1000).toISOString() }
      return true
    }
    if (credentials.type === 'session' && (force || !credentials.cookie || expiring(credentials.expiresAt))) {
      const auth = this.spec.auth.find((a): a is SessionAuth => a.type === 'session')
      if (!auth) throw new Error(`${this.spec.id} does not accept a session login`)
      const scope = { config: this.connection.config, credentials: { username: credentials.username, password: credentials.password } }
      const body = Object.fromEntries(Object.entries(auth.login.body).map(([k, v]) => [k, renderRequired(v, scope, `login ${k}`)]))
      const url = `${this.baseUrl}${auth.login.path}`
      await assertEgressAllowed(url, this.options.egress)
      const response = await this.fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) })
      await response.body?.cancel().catch(() => undefined)
      if (!response.ok) throw new ConnectorHttpError(`Login failed (${response.status})`, response.status === 400 ? 401 : response.status)
      const jar = new Map<string, string>()
      for (const line of response.headers.getSetCookie()) {
        const [pair] = line.split(';')
        const eq = pair!.indexOf('=')
        if (eq > 0) jar.set(pair!.slice(0, eq).trim(), pair!.slice(eq + 1).trim())
      }
      // The first cookie is the session itself; the others (load-balancer routes) are optional.
      if (!jar.has(auth.cookies[0]!)) throw new ConnectorHttpError(`Login returned no ${auth.cookies[0]} cookie`, 401)
      const cookie = auth.cookies.filter((c) => jar.has(c)).map((c) => `${c}=${jar.get(c)}`).join('; ')
      this.connection.credentials = { ...credentials, cookie, expiresAt: new Date(Date.now() + auth.ttlSeconds * 1000).toISOString() }
      return true
    }
    return false
  }

  private async refresh(): Promise<boolean> {
    if (await this.obtain(true)) {
      return true
    }
    const { credentials, oauthClient } = this.connection
    if (credentials.type !== 'oauth2' || !credentials.refreshToken || !oauthClient) {
      return false
    }
    const refreshed = await refreshCredentials(
      this.spec,
      credentials,
      oauthClient,
      this.connection.config,
      this.fetchImpl
    )
    this.connection.credentials = refreshed
    await this.connection.onCredentials?.(refreshed)
    return true
  }

  async request<T = any>(request: HttpRequest): Promise<HttpResponse<T>> {
    if (needsRefresh(this.connection.credentials)) {
      await this.refresh()
    }
    await this.obtain(false)
    const url = new URL(/^https?:\/\//.test(request.url) ? request.url : `${this.baseUrl}${request.url}`)
    await assertEgressAllowed(url.toString(), this.options.egress)

    const { maxRetries, retryOn, retryAfterHeader } = this.spec.rateLimit
    let refreshed = false
    for (let attempt = 0; ; attempt++) {
      await this.throttle()
      const auth = applyAuth(this.spec, this.connection.credentials)
      const target = new URL(url)
      for (const [key, value] of Object.entries({ ...(request.query ?? {}), ...auth.query })) {
        if (value !== undefined) {
          target.searchParams.set(key, String(value))
        }
      }
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': this.options.userAgent ?? 'connector-kit/0.1',
        ...(this.spec.headers ?? {}),
        ...(request.headers ?? {}),
        ...auth.headers
      }
      let body: string | undefined
      if (request.body !== undefined) {
        headers['Content-Type'] ??= 'application/json'
        body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body)
      }

      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 60_000)
      const onAbort = () => controller.abort()
      this.options.signal?.addEventListener('abort', onAbort)
      let response: Response
      try {
        response = await this.fetchImpl(target.toString(), {
          method: request.method ?? 'GET',
          headers,
          body: body ?? null,
          signal: controller.signal,
          redirect: this.options.egress === 'any' ? 'follow' : 'error'
        })
      } catch (error) {
        clearTimeout(timeout)
        this.options.signal?.removeEventListener('abort', onAbort)
        if (this.options.signal?.aborted) {
          throw error
        }
        if (attempt < maxRetries) {
          await this.sleep(Math.min(30_000, 500 * 2 ** attempt))
          continue
        }
        throw new ConnectorHttpError(`Request to ${target.origin} failed: ${(error as Error).message}`, 0)
      } finally {
        clearTimeout(timeout)
        this.options.signal?.removeEventListener('abort', onAbort)
      }

      if (response.status === 401 && !refreshed && (await this.refresh().catch(() => false))) {
        refreshed = true
        continue
      }
      if (retryOn.includes(response.status) && attempt < maxRetries) {
        await response.body?.cancel().catch(() => undefined)
        const wait = retryAfterMs(response.headers, retryAfterHeader) ?? Math.min(30_000, 500 * 2 ** attempt)
        await this.sleep(wait + Math.floor(Math.random() * 250))
        continue
      }

      const text = await this.readBody(response)
      let data: any = text
      if (text && (response.headers.get('content-type') ?? '').includes('json')) {
        data = JSON.parse(text)
      } else if (text) {
        try {
          data = JSON.parse(text)
        } catch {
          data = text
        }
      }
      if (!response.ok) {
        const detail = typeof data === 'string' ? data.slice(0, 300) : JSON.stringify(data).slice(0, 300)
        throw new ConnectorHttpError(
          `${request.method ?? 'GET'} ${target.pathname} returned ${response.status}: ${detail}`,
          response.status,
          data
        )
      }
      if (this.spec.errors && data && typeof data === 'object') {
        const reported = queryOne(data, this.spec.errors)
        if (reported !== undefined && reported !== null && (!Array.isArray(reported) || reported.length > 0)) {
          const detail = JSON.stringify(reported).slice(0, 300)
          throw new ConnectorHttpError(`${request.method ?? 'GET'} ${target.pathname} reported errors: ${detail}`, response.status, data)
        }
      }
      return { status: response.status, headers: response.headers, data }
    }
  }

  private async readBody(response: Response): Promise<string> {
    const max = this.options.maxResponseBytes ?? 50 * 1024 * 1024
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > max) {
      throw new ConnectorHttpError(`Response larger than ${max} bytes`, response.status)
    }
    if (!response.body) {
      return response.text()
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      size += value.byteLength
      if (size > max) {
        await reader.cancel()
        throw new ConnectorHttpError(`Response larger than ${max} bytes`, response.status)
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
}
