import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { googleSearchConsole } from '../../src/connectors/index.ts'
import { searchRecord, siteUrlOf } from '../../src/connectors/google-search-console.ts'
import { parseConnectorSpec, type ConnectionContext } from '../../src/index.ts'
import { mockRuntime, readAll, records } from '../helpers.ts'

const connection = (config: Record<string, unknown> = {}): ConnectionContext => ({
  config: { siteUrl: 'sc-domain:example.com', ...config },
  credentials: { type: 'oauth2', accessToken: 'token' }
})

const QUERY = /\/webmasters\/v3\/sites\/sc-domain%3Aexample\.com\/searchAnalytics\/query$/

describe('google search console', () => {
  beforeEach(() => {
    // 10 Dec 2026, 04:00 UTC is still 9 Dec in California: the last full day is 8 Dec.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T04:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('parses', () => {
    const spec = parseConnectorSpec(googleSearchConsole.spec)
    expect(Object.keys(spec.streams)).toEqual(['daily', 'queries', 'pages', 'countries_devices', 'query_pages'])
    expect(spec.streams.query_pages!.optional).toBe(true)
    expect(spec.auth[0]).toMatchObject({ scopes: ['https://www.googleapis.com/auth/webmasters.readonly'] })
  })

  it('tests that the site is a verified property of the account', async () => {
    const sites = {
      siteEntry: [
        { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
        { siteUrl: 'https://blog.example.org/', permissionLevel: 'siteUnverifiedUser' }
      ]
    }
    const { runtime } = mockRuntime([{ path: '/webmasters/v3/sites', body: sites }])
    expect(await runtime.test(googleSearchConsole, connection())).toEqual({ account: 'sc-domain:example.com' })
    await expect(runtime.test(googleSearchConsole, connection({ siteUrl: 'https://blog.example.org' }))).rejects.toThrow(
      'https://blog.example.org/ is not a verified property of this Google account. Its properties: sc-domain:example.com'
    )
  })

  it('reads the daily totals for the whole window in one request, finalised data only', async () => {
    const { fetch, runtime } = mockRuntime([
      {
        method: 'POST',
        path: QUERY,
        body: { rows: [{ keys: ['2026-12-06'], clicks: 12, impressions: 340, ctr: 0.035, position: 8.4 }] }
      }
    ])
    const batches = await readAll(runtime, googleSearchConsole, connection({ historyDays: '3' }), 'daily')
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0]!.body).toEqual({
      startDate: '2026-12-06',
      endDate: '2026-12-08',
      dimensions: ['date'],
      type: 'web',
      dataState: 'final',
      rowLimit: 25_000,
      startRow: 0
    })
    expect(records(batches)[0]).toMatchObject({
      externalId: '2026-12-06|web',
      properties: { date: '2026-12-06', search_type: 'web', clicks: 12, impressions: 340, ctr: 0.035, position: 8.4 }
    })
    expect(batches.at(-1)!.state).toEqual({ cursor: '2026-12-06' })
  })

  it('reads other reports a day at a time from three days before the cursor, paging full days', async () => {
    const full = Array.from({ length: 25_000 }, (_, i) => ({ keys: ['2026-12-05', `query ${i}`], clicks: 0, impressions: 1, ctr: 0, position: 40 }))
    const { fetch, runtime } = mockRuntime([
      {
        method: 'POST',
        path: QUERY,
        respond: ({ body }) => {
          const { startDate, startRow } = body as { startDate: string; startRow: number }
          if (startDate === '2026-12-05' && startRow === 0) return { body: { rows: full } }
          if (startDate === '2026-12-05') return { body: { rows: [{ keys: ['2026-12-05', 'last'], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }] } }
          if (startDate === '2026-12-07') return { body: { rows: [{ keys: ['2026-12-07', 'semantic layer'], clicks: 4, impressions: 9, ctr: 0.44, position: 1.2 }] } }
          return { body: {} }
        }
      }
    ])
    const batches = await readAll(runtime, googleSearchConsole, connection({ searchType: 'image' }), 'queries', { cursor: '2026-12-08' })
    const asked = fetch.calls.map((call) => {
      const body = call.body as { startDate: string; endDate: string; startRow: number; type: string }
      return `${body.startDate}..${body.endDate}@${body.startRow}:${body.type}`
    })
    expect(asked).toEqual([
      '2026-12-05..2026-12-05@0:image',
      '2026-12-05..2026-12-05@25000:image',
      '2026-12-06..2026-12-06@0:image',
      '2026-12-07..2026-12-07@0:image',
      '2026-12-08..2026-12-08@0:image'
    ])
    expect(batches[0]!.state).toEqual({ cursor: '2026-12-08', page: { start: '2026-12-05', end: '2026-12-08', day: '2026-12-05', startRow: 25_000 } })
    expect(batches[1]!.state).toEqual({ cursor: '2026-12-08', page: { start: '2026-12-05', end: '2026-12-08', day: '2026-12-06', startRow: 0 } })
    // Finalised data had not reached 8 Dec yet: the cursor stays where it was.
    expect(batches.at(-1)!.state).toEqual({ cursor: '2026-12-08' })
    expect(records(batches)).toHaveLength(25_002)
    expect(records(batches).at(-1)).toMatchObject({ externalId: '2026-12-07|semantic layer|image', properties: { query: 'semantic layer', clicks: 4 } })
  })

  it('resumes an interrupted run at its day and row', async () => {
    const { fetch, runtime } = mockRuntime([{ method: 'POST', path: QUERY, body: {} }])
    await readAll(runtime, googleSearchConsole, connection(), 'pages', {
      cursor: '2026-12-01',
      page: { start: '2026-11-28', end: '2026-12-08', day: '2026-12-07', startRow: 25_000 }
    })
    expect(fetch.calls.map((call) => (call.body as { startDate: string; startRow: number }))).toEqual([
      expect.objectContaining({ startDate: '2026-12-07', startRow: 25_000, dimensions: ['date', 'page'] }),
      expect.objectContaining({ startDate: '2026-12-08', startRow: 0 })
    ])
  })

  it('names sites the way Search Console does', () => {
    expect(siteUrlOf('sc-domain:Example.com')).toBe('sc-domain:example.com')
    expect(siteUrlOf('https://www.example.com')).toBe('https://www.example.com/')
    expect(() => siteUrlOf('example.com')).toThrow(/sc-domain:example.com/)
    expect(searchRecord({ keys: ['2026-12-01', 'aus', 'MOBILE'] }, ['date', 'country', 'device'], 'web')).toEqual({
      date: '2026-12-01',
      country: 'aus',
      device: 'MOBILE',
      search_type: 'web',
      clicks: 0,
      impressions: 0,
      ctr: null,
      position: null,
      id: '2026-12-01|aus|MOBILE|web'
    })
  })
})
