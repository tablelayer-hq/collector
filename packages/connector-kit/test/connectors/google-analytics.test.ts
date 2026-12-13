import { describe, expect, it } from 'vitest'

import { googleAnalytics, googleSearchConsole } from '../../src/connectors/index.ts'
import { googleAnalyticsReports, propertyIdOf, reportRecord } from '../../src/connectors/google-analytics.ts'
import { parseConnectorSpec, type ConnectionContext } from '../../src/index.ts'
import { mockRuntime, readAll, records } from '../helpers.ts'

const connection = (config: Record<string, unknown> = {}): ConnectionContext => ({
  config: { propertyId: '123456789', ...config },
  credentials: { type: 'oauth2', accessToken: 'token' }
})

const RUN = /\/v1beta\/properties\/123456789:runReport$/

const row = (date: string, dims: string[], metrics: number[]) => ({
  dimensionValues: [date, ...dims].map((value) => ({ value })),
  metricValues: metrics.map((value) => ({ value: String(value) }))
})

describe('google analytics 4', () => {
  it('parses, with daily reports whose metrics add up', () => {
    const spec = parseConnectorSpec(googleAnalytics.spec)
    expect(Object.keys(spec.streams)).toEqual(['daily', 'traffic_sources', 'landing_pages', 'pages', 'locations_devices', 'events'])
    for (const report of Object.values(googleAnalyticsReports)) {
      expect(report.report.dimensions[0]).toBe('date')
      expect(report.report.dimensions.length).toBeLessThanOrEqual(9)
      expect(report.report.metrics.filter((m) => /rate|average|bounce|perSession/i.test(m))).toEqual([])
    }
    expect(spec.auth[0]).toMatchObject({ type: 'oauth2', scopes: ['https://www.googleapis.com/auth/analytics.readonly'] })
  })

  it('asks Google for its read-only scope alone, never earlier grants', () => {
    for (const connector of [googleAnalytics, googleSearchConsole]) {
      const auth = parseConnectorSpec(connector.spec).auth[0]
      expect(auth?.type).toBe('oauth2')
      if (auth?.type !== 'oauth2') continue
      expect(auth.scopes.length).toBe(1)
      expect(auth.scopes[0]).toMatch(/\.readonly$/)
      expect(auth.authorizeParams).not.toHaveProperty('include_granted_scopes')
    }
  })

  it('tests with a one-row report and names the property, time zone and currency', async () => {
    const { fetch, runtime } = mockRuntime([
      { method: 'POST', path: RUN, body: { rows: [], rowCount: 0, metadata: { timeZone: 'Australia/Sydney', currencyCode: 'AUD' } } }
    ])
    expect(await runtime.test(googleAnalytics, connection({ propertyId: 'properties/123456789' }))).toEqual({
      account: 'GA4 property 123456789 (Australia/Sydney, AUD)'
    })
    expect(fetch.calls[0]!.body).toMatchObject({ dateRanges: [{ startDate: '7daysAgo', endDate: 'yesterday' }], limit: 1 })
  })

  it('reads the history window in pages and moves the cursor to the last day once done', async () => {
    const { fetch, runtime } = mockRuntime([
      {
        method: 'POST',
        path: RUN,
        respond: ({ body }) => {
          const offset = Number((body as { offset: number }).offset)
          const all = [
            row('20261207', ['google', 'organic', '(organic)'], [10, 6, 9, 4, 1, 0]),
            row('20261208', ['google', 'cpc', 'Brand | AU'], [5, 3, 5, 5, 2, 99.5]),
            row('20261209', ['(direct)', '(none)', '(direct)'], [7, 4, 7, 2, 0, 0])
          ]
          return { body: { rows: all.slice(offset, offset + 2), rowCount: all.length } }
        }
      }
    ])
    const batches = await readAll(runtime, googleAnalytics, connection({ historyDays: '30' }), 'traffic_sources')
    expect(fetch.calls).toHaveLength(2)
    expect(fetch.calls[0]!.body).toMatchObject({
      dateRanges: [{ startDate: '29daysAgo', endDate: 'yesterday' }],
      dimensions: [{ name: 'date' }, { name: 'sessionSource' }, { name: 'sessionMedium' }, { name: 'sessionCampaignName' }],
      limit: 10_000,
      offset: 0
    })
    expect(batches[0]!.state).toEqual({ cursor: undefined, page: { start: '29daysAgo', offset: 2 } })
    expect(batches.at(-1)!.state).toEqual({ cursor: '2026-12-09' })
    const all = records(batches)
    expect(all).toHaveLength(3)
    expect(all[1]).toMatchObject({
      externalId: '2026-12-08|google|cpc|Brand \\| AU',
      properties: { date: '2026-12-08', session_source: 'google', session_medium: 'cpc', session_campaign_name: 'Brand | AU', sessions: 5, key_events: 2, total_revenue: 99.5 }
    })
  })

  it('starts three days before the cursor and keeps it when no new day came back', async () => {
    const { fetch, runtime } = mockRuntime([{ method: 'POST', path: RUN, body: { rowCount: 0 } }])
    const batches = await readAll(runtime, googleAnalytics, connection(), 'daily', { cursor: '2026-11-20' })
    expect(fetch.calls[0]!.body).toMatchObject({ dateRanges: [{ startDate: '2026-11-17', endDate: 'yesterday' }] })
    expect(batches.at(-1)!.state).toEqual({ cursor: '2026-11-20' })
  })

  it('maps metric strings to numbers and refuses a measurement ID', () => {
    expect(reportRecord(row('20260101', ['purchase'], [3, 2, 3, 45.25]), ['date', 'eventName'], ['eventCount', 'totalUsers', 'keyEvents', 'eventValue'])).toEqual({
      date: '2026-01-01',
      event_name: 'purchase',
      event_count: 3,
      total_users: 2,
      key_events: 3,
      event_value: 45.25,
      id: '2026-01-01|purchase'
    })
    expect(() => propertyIdOf('G-ABC123')).toThrow(/Property ID/)
  })
})
