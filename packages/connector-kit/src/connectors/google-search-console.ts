import type { StreamSpec } from '../spec.ts'
import { defineConnector, type ConnectorHttp, type StreamState } from '../types.ts'
import { addDays, googleOAuth, intSetting, readWindow, reportRowId, today } from './google-reports.ts'

/*
 * Google Search Console, through the Search Analytics API
 * (`POST /webmasters/v3/sites/{siteUrl}/searchAnalytics/query`,
 * developers.google.com/webmaster-tools/v1/searchanalytics/query).
 *
 * Every stream is a daily report of one site and one search type (web by
 * default): clicks, impressions, click-through rate and average position, by
 * date and the stream's dimensions. A record is one row, its id the date and
 * key values.
 *
 * Things to know before writing definitions over it:
 * - Average position is weighted by impressions; average it with impressions
 *   as the weight, never as a plain mean of rows. CTR is clicks / impressions.
 * - Rows by query leave out anonymised (rare) queries, so their clicks add up to
 *   less than the daily totals; the `daily` stream has the full totals.
 * - Google returns the top rows only: at most 50,000 rows a day per search type.
 *
 * Only finalised data is read (`dataState: final`), which usually lags two to
 * three days. The cursor is the last date that returned rows; the next run
 * starts three days before it. Streams with more than the date dimension read
 * one day per request, in pages of 25,000 rows; an interrupted run resumes at
 * its day and row.
 */

const PAGE_ROWS = 25_000
const LOOKBACK_DAYS = 3

type Report = { dimensions: string[] }

const REPORTS: Record<string, StreamSpec & { report: Report }> = {
  daily: {
    label: 'GSC_DAY',
    description: 'Clicks, impressions, CTR and average position per day for the whole site, anonymised queries included.',
    report: { dimensions: ['date'] },
    request: { method: 'POST', path: '/sites/{{config.siteUrl}}/searchAnalytics/query' },
    records: '$',
    id: '$.id'
  },
  queries: {
    label: 'GSC_QUERY',
    description: 'Clicks, impressions, CTR and average position per day by search query (anonymised queries left out).',
    report: { dimensions: ['date', 'query'] },
    request: { method: 'POST', path: '/sites/{{config.siteUrl}}/searchAnalytics/query' },
    records: '$',
    id: '$.id'
  },
  pages: {
    label: 'GSC_PAGE',
    description: 'Clicks, impressions, CTR and average position per day by page URL.',
    report: { dimensions: ['date', 'page'] },
    request: { method: 'POST', path: '/sites/{{config.siteUrl}}/searchAnalytics/query' },
    records: '$',
    id: '$.id'
  },
  countries_devices: {
    label: 'GSC_AUDIENCE',
    description: 'Clicks, impressions, CTR and average position per day by country (ISO 3166-1 alpha-3) and device.',
    report: { dimensions: ['date', 'country', 'device'] },
    request: { method: 'POST', path: '/sites/{{config.siteUrl}}/searchAnalytics/query' },
    records: '$',
    id: '$.id'
  },
  query_pages: {
    label: 'GSC_QUERY_PAGE',
    description: 'Clicks, impressions, CTR and average position per day by query and page. The most expensive report; off by default.',
    report: { dimensions: ['date', 'query', 'page'] },
    request: { method: 'POST', path: '/sites/{{config.siteUrl}}/searchAnalytics/query' },
    records: '$',
    id: '$.id',
    optional: true
  }
}

const SEARCH_TYPES = ['web', 'image', 'video', 'news', 'discover', 'googleNews'] as const

export const searchTypeOf = (value: unknown) => {
  const type = String(value ?? 'web')
  return (SEARCH_TYPES as readonly string[]).includes(type) ? type : 'web'
}

/** The site as Search Console names it: `sc-domain:example.com` or a URL prefix ending in `/`. */
export function siteUrlOf(value: unknown): string {
  const site = String(value ?? '').trim()
  if (/^sc-domain:[a-z0-9.-]+$/i.test(site)) {
    return site.toLowerCase()
  }
  if (/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(site)) {
    return site.endsWith('/') ? site : `${site}/`
  }
  throw new Error('The site is a Search Console property: sc-domain:example.com for a domain property, or https://www.example.com/ for a URL-prefix property.')
}

/** One response row as a record: the keys by dimension name, then the four measures. */
export function searchRecord(
  row: { keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number },
  dimensions: string[],
  searchType: string
): Record<string, string | number | null> {
  const record: Record<string, string | number | null> = {}
  dimensions.forEach((name, index) => {
    record[name] = row.keys?.[index] ?? null
  })
  record.search_type = searchType
  record.clicks = row.clicks ?? 0
  record.impressions = row.impressions ?? 0
  record.ctr = row.ctr ?? null
  record.position = row.position ?? null
  record.id = reportRowId([...dimensions.map((name) => record[name] as string | null), searchType])
  return record
}

type Resume = { start: string; end: string; day: string; startRow: number }

async function* readReport(http: ConnectorHttp, siteUrl: string, report: Report, state: StreamState, searchType: string, historyDays: number) {
  const resume = state.page as Resume | undefined
  // Search Console days are Pacific time.
  const window = resume ?? { ...readWindow(state.cursor, { end: addDays(today(new Date(), 'America/Los_Angeles'), -1), historyDays, lookbackDays: LOOKBACK_DAYS }), day: '', startRow: 0 }
  const { start, end } = window
  let latest = typeof state.cursor === 'string' ? state.cursor : undefined
  const url = `/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`
  // The daily totals fit in one request for the whole window; other reports go a day at a time.
  const byDay = report.dimensions.length > 1
  let day = byDay ? window.day || start : start
  let startRow = window.startRow
  for (;;) {
    const response = await http.request({
      method: 'POST',
      url,
      body: {
        startDate: day,
        endDate: byDay ? day : end,
        dimensions: report.dimensions,
        type: searchType,
        dataState: 'final',
        rowLimit: PAGE_ROWS,
        startRow
      }
    })
    const rows: any[] = response.data?.rows ?? []
    const records = rows.map((row) => searchRecord(row, report.dimensions, searchType))
    for (const record of records) {
      if (typeof record.date === 'string' && (!latest || record.date > latest)) {
        latest = record.date
      }
    }
    const morePages = rows.length === PAGE_ROWS
    const nextDay = byDay && !morePages && day < end ? addDays(day, 1) : undefined
    if (!morePages && !nextDay) {
      yield { records, state: { cursor: latest } }
      return
    }
    startRow = morePages ? startRow + rows.length : 0
    day = nextDay ?? day
    yield { records, state: { cursor: state.cursor, page: { start, end, day, startRow } satisfies Resume } }
  }
}

const streams: Record<string, StreamSpec> = Object.fromEntries(Object.entries(REPORTS).map(([name, { report: _report, ...stream }]) => [name, stream]))

export const googleSearchConsole = defineConnector({
  spec: {
    id: 'google-search-console',
    name: 'Google Search Console',
    category: 'marketing',
    description: 'Daily Google Search clicks, impressions, CTR and position for one site: totals, queries, pages, countries and devices.',
    docsUrl: 'https://developers.google.com/webmaster-tools/v1/searchanalytics/query',
    auth: [googleOAuth(['https://www.googleapis.com/auth/webmasters.readonly'])],
    config: {
      siteUrl: {
        label: 'Site',
        placeholder: 'sc-domain:example.com',
        help: 'The property exactly as Search Console lists it: sc-domain:example.com for a domain property, or https://www.example.com/ for a URL-prefix property. The account that signs in needs at least restricted access to it.'
      },
      searchType: {
        label: 'Search type',
        type: 'select',
        required: false,
        default: 'web',
        options: [
          { value: 'web', label: 'Web' },
          { value: 'image', label: 'Image' },
          { value: 'video', label: 'Video' },
          { value: 'news', label: 'News tab' },
          { value: 'discover', label: 'Discover' },
          { value: 'googleNews', label: 'Google News' }
        ]
      },
      historyDays: {
        label: 'Days of history',
        required: false,
        default: '480',
        help: 'How far back the first run reads (1 to 500). Search Console keeps about 16 months.'
      }
    },
    baseUrl: 'https://www.googleapis.com/webmasters/v3',
    // 1,200 queries a minute per site and per user; heavy reports also spend a load quota.
    rateLimit: { requestsPerSecond: 5 },
    streams
  },
  hooks: {
    read(stream, state, ctx) {
      const report = REPORTS[stream.name]?.report
      if (!report) {
        return undefined
      }
      const config = ctx.connection.config
      return readReport(ctx.http, siteUrlOf(config.siteUrl), report, state, searchTypeOf(config.searchType), intSetting(config.historyDays, 480, 1, 500))
    },
    async test(ctx) {
      const siteUrl = siteUrlOf(ctx.connection.config.siteUrl)
      const response = await ctx.http.request({ url: '/sites' })
      const sites: Array<{ siteUrl?: string; permissionLevel?: string }> = response.data?.siteEntry ?? []
      const site = sites.find((entry) => entry.siteUrl === siteUrl)
      if (!site || site.permissionLevel === 'siteUnverifiedUser') {
        const listed = sites.filter((entry) => entry.permissionLevel !== 'siteUnverifiedUser').map((entry) => entry.siteUrl)
        throw new Error(`${siteUrl} is not a verified property of this Google account.${listed.length ? ` Its properties: ${listed.join(', ')}` : ''}`)
      }
      return { account: siteUrl }
    }
  },
  beta: true
})

export const googleSearchConsoleReports = REPORTS
