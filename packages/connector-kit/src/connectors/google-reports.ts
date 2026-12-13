import type { AuthSpec } from '../spec.ts'

/*
 * Shared by the Google report connectors (Analytics, Search Console): Google
 * OAuth with offline access and only the connector's own read-only scope
 * (no include_granted_scopes, so a token never carries scopes granted earlier
 * to the same client), and the date arithmetic of daily reports read
 * incrementally. A report's cursor is the last day that returned rows
 * (YYYY-MM-DD); the next run starts `lookbackDays` before it, because recent
 * days are still being processed, and upserts the rows again by id.
 */

export function googleOAuth(scopes: string[]): AuthSpec {
  return {
    type: 'oauth2',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes,
    scopeSeparator: ' ',
    pkce: true,
    clientAuth: 'body',
    authorizeParams: { access_type: 'offline', prompt: 'consent' }
  }
}

/** `YYYY-MM-DD` plus `days` (negative to go back). */
export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/** Today as `YYYY-MM-DD` in UTC, or in `timeZone` when given. */
export function today(now: Date = new Date(), timeZone?: string): string {
  if (!timeZone) {
    return now.toISOString().slice(0, 10)
  }
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

/** A whole number setting within bounds, or the default. */
export function intSetting(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback
}

/** The days a run reads: from the cursor less the lookback (or the history window) to `end`. */
export function readWindow(
  cursor: unknown,
  options: { end: string; historyDays: number; lookbackDays: number }
): { start: string; end: string } {
  const earliest = addDays(options.end, -(options.historyDays - 1))
  const fromCursor = typeof cursor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cursor) ? addDays(cursor, -options.lookbackDays) : undefined
  const start = fromCursor && fromCursor > earliest ? fromCursor : earliest
  return { start, end: options.end }
}

/** A record id from its key values; `|` and `\` inside a value are escaped so ids stay unique. */
export const reportRowId = (keys: Array<string | null | undefined>) =>
  keys.map((key) => String(key ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|')).join('|')
