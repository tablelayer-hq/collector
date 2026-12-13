import { propertyName } from '../runtime/mapper.ts'
import type { StreamSpec } from '../spec.ts'
import { defineConnector, type ConnectorHttp, type StreamState } from '../types.ts'
import { addDays, googleOAuth, intSetting, reportRowId } from './google-reports.ts'

/*
 * Google Analytics 4, through the Data API v1beta `runReport`
 * (developers.google.com/analytics/devguides/reporting/data/v1).
 *
 * Every stream is a fixed daily report: the `date` dimension plus a few others,
 * and metrics that add up across days. A record is one report row, its id the
 * date and dimension values. Rates and averages (bounce rate, engagement rate,
 * average session duration) are left out: they are ratios of the counts here
 * and should be computed from them, not summed.
 *
 * User counts (`total_users`, `new_users`, `active_users`) are distinct users
 * per row. Summing them over days or over sources counts a person once per row,
 * so a definition over users wants the daily report and a note, not a sum.
 *
 * Reads are incremental by day: the cursor is the last date that returned rows,
 * and the next run starts three days before it (GA4 keeps processing recent
 * days) and ends yesterday in the property's time zone. The first run reads
 * `historyDays` back. Pages of 10,000 rows by offset; an interrupted run resumes
 * at its offset. Requests spend the property's API tokens (200,000 a day on a
 * standard property).
 *
 * GA4 may hide rows with few users (thresholding) and fold rare values into an
 * `(other)` row on large properties; both are passed through as GA4 returns them.
 */

const PAGE_ROWS = 10_000
const LOOKBACK_DAYS = 3

type Report = { dimensions: string[]; metrics: string[] }

const REPORTS: Record<string, StreamSpec & { report: Report }> = {
  daily: {
    label: 'GA4_DAY',
    description: 'One row per day: sessions, users, page views, events, key events and revenue for the whole property.',
    report: {
      dimensions: ['date'],
      metrics: ['sessions', 'engagedSessions', 'totalUsers', 'newUsers', 'activeUsers', 'screenPageViews', 'eventCount', 'keyEvents', 'totalRevenue', 'userEngagementDuration']
    },
    request: { method: 'POST', path: '/v1beta/properties/{{config.propertyId}}:runReport' },
    records: '$',
    id: '$.id'
  },
  traffic_sources: {
    label: 'GA4_TRAFFIC_SOURCE',
    description: 'Sessions, key events and revenue per day by session source, medium and campaign.',
    report: {
      dimensions: ['date', 'sessionSource', 'sessionMedium', 'sessionCampaignName'],
      metrics: ['sessions', 'engagedSessions', 'totalUsers', 'newUsers', 'keyEvents', 'totalRevenue']
    },
    request: { method: 'POST', path: '/v1beta/properties/{{config.propertyId}}:runReport' },
    records: '$',
    id: '$.id'
  },
  landing_pages: {
    label: 'GA4_LANDING_PAGE',
    description: 'Sessions, key events and revenue per day by the page a session started on.',
    report: {
      dimensions: ['date', 'landingPage'],
      metrics: ['sessions', 'engagedSessions', 'newUsers', 'keyEvents', 'totalRevenue']
    },
    request: { method: 'POST', path: '/v1beta/properties/{{config.propertyId}}:runReport' },
    records: '$',
    id: '$.id',
    optional: true
  },
  pages: {
    label: 'GA4_PAGE',
    description: 'Views, users and engagement time per day by page path.',
    report: {
      dimensions: ['date', 'pagePath'],
      metrics: ['screenPageViews', 'activeUsers', 'eventCount', 'userEngagementDuration']
    },
    request: { method: 'POST', path: '/v1beta/properties/{{config.propertyId}}:runReport' },
    records: '$',
    id: '$.id',
    optional: true
  },
  locations_devices: {
    label: 'GA4_AUDIENCE',
    description: 'Sessions, users, key events and revenue per day by country and device category.',
    report: {
      dimensions: ['date', 'country', 'deviceCategory'],
      metrics: ['sessions', 'totalUsers', 'newUsers', 'keyEvents', 'totalRevenue']
    },
    request: { method: 'POST', path: '/v1beta/properties/{{config.propertyId}}:runReport' },
    records: '$',
    id: '$.id'
  },
  events: {
    label: 'GA4_EVENT',
    description: 'Event counts, users and key events per day by event name.',
    report: {
      dimensions: ['date', 'eventName'],
      metrics: ['eventCount', 'totalUsers', 'keyEvents', 'eventValue']
    },
    request: { method: 'POST', path: '/v1beta/properties/{{config.propertyId}}:runReport' },
    records: '$',
    id: '$.id'
  }
}

/** The numeric property id from `123456789` or `properties/123456789`. */
export function propertyIdOf(value: unknown): string {
  const id = String(value ?? '').trim().replace(/^properties\//, '')
  if (!/^\d+$/.test(id)) {
    throw new Error('The GA4 property ID is a number (Admin → Property settings → Property ID).')
  }
  return id
}

/** GA4's `YYYYMMDD` date as `YYYY-MM-DD`. */
export const isoDay = (value: string) => (/^\d{8}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}` : value)

/** One response row as a record: dimension values by snake_case name, metric values as numbers. */
export function reportRecord(
  row: { dimensionValues?: Array<{ value?: string }>; metricValues?: Array<{ value?: string }> },
  dimensions: string[],
  metrics: string[]
): Record<string, string | number | null> {
  const record: Record<string, string | number | null> = {}
  dimensions.forEach((name, index) => {
    const value = row.dimensionValues?.[index]?.value ?? null
    record[propertyName(name)] = name === 'date' && value ? isoDay(value) : value
  })
  metrics.forEach((name, index) => {
    const value = Number(row.metricValues?.[index]?.value)
    record[propertyName(name)] = Number.isFinite(value) ? value : null
  })
  record.id = reportRowId(dimensions.map((name) => record[propertyName(name)] as string | null))
  return record
}

type Resume = { start: string; offset: number }

async function* readReport(http: ConnectorHttp, propertyId: string, report: Report, state: StreamState, historyDays: number) {
  const resume = state.page as Resume | undefined
  const cursor = typeof state.cursor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(state.cursor) ? state.cursor : undefined
  const start = resume?.start ?? (cursor ? addDays(cursor, -LOOKBACK_DAYS) : `${historyDays - 1}daysAgo`)
  let offset = resume?.offset ?? 0
  let latest = cursor
  for (;;) {
    const response = await http.request({
      method: 'POST',
      url: `/v1beta/properties/${propertyId}:runReport`,
      body: {
        dateRanges: [{ startDate: start, endDate: 'yesterday' }],
        dimensions: report.dimensions.map((name) => ({ name })),
        metrics: report.metrics.map((name) => ({ name })),
        orderBys: report.dimensions.map((name) => ({ dimension: { dimensionName: name } })),
        limit: PAGE_ROWS,
        offset
      }
    })
    const rows: any[] = response.data?.rows ?? []
    const records = rows.map((row) => reportRecord(row, report.dimensions, report.metrics))
    for (const record of records) {
      const day = record.date
      if (typeof day === 'string' && (!latest || day > latest)) {
        latest = day
      }
    }
    offset += rows.length
    const total = Number(response.data?.rowCount ?? 0)
    const done = rows.length === 0 || offset >= total
    // The cursor moves only once the whole window is read.
    yield { records, state: done ? { cursor: latest } : { cursor: state.cursor, page: { start, offset } } }
    if (done) {
      return
    }
  }
}

const streams: Record<string, StreamSpec> = Object.fromEntries(
  Object.entries(REPORTS).map(([name, { report, ...stream }]) => [
    name,
    {
      ...stream,
      description: `${stream.description} Dimensions: ${report.dimensions.join(', ')}. Metrics: ${report.metrics.join(', ')}.`
    }
  ])
)

export const googleAnalytics = defineConnector({
  spec: {
    id: 'google-analytics',
    name: 'Google Analytics 4',
    category: 'analytics',
    description:
      'Daily GA4 reports of one property: totals, traffic sources, landing pages, pages, countries and devices, and events, with counts that add up across days.',
    docsUrl: 'https://developers.google.com/analytics/devguides/reporting/data/v1',
    auth: [googleOAuth(['https://www.googleapis.com/auth/analytics.readonly'])],
    config: {
      propertyId: {
        label: 'Property ID',
        placeholder: '123456789',
        help: 'GA4 Admin → Property settings → Property ID (a number, not the G- measurement ID). The account that signs in needs at least the Viewer role.'
      },
      historyDays: {
        label: 'Days of history',
        required: false,
        default: '400',
        help: 'How far back the first run reads (1 to 1,500). Later runs read only new days.'
      }
    },
    baseUrl: 'https://analyticsdata.googleapis.com',
    // Ten concurrent requests per property; a run is sequential, so one at a time is enough.
    rateLimit: { requestsPerSecond: 2 },
    streams
  },
  hooks: {
    read(stream, state, ctx) {
      const report = REPORTS[stream.name]?.report
      if (!report) {
        return undefined
      }
      const config = ctx.connection.config
      return readReport(ctx.http, propertyIdOf(config.propertyId), report, state, intSetting(config.historyDays, 400, 1, 1500))
    },
    async test(ctx) {
      const propertyId = propertyIdOf(ctx.connection.config.propertyId)
      const response = await ctx.http.request({
        method: 'POST',
        url: `/v1beta/properties/${propertyId}:runReport`,
        body: { dateRanges: [{ startDate: '7daysAgo', endDate: 'yesterday' }], metrics: [{ name: 'sessions' }], limit: 1 }
      })
      const zone = response.data?.metadata?.timeZone
      const currency = response.data?.metadata?.currencyCode
      return { account: `GA4 property ${propertyId}${zone ? ` (${[zone, currency].filter(Boolean).join(', ')})` : ''}` }
    }
  },
  beta: true
})

export const googleAnalyticsReports = REPORTS
