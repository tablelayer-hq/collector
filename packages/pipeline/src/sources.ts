// What the runner reads from. The collector implements these over its configured
// sources (connector-kit API connectors, Postgres, MongoDB); tests and the conformance
// suite implement them over recorded pages and rows. A pipeline names sources by
// binding name; the implementation decides which configured source that is.

export interface FetchPage {
  records: Array<{ raw: unknown; deleted?: boolean }>;
}

export interface QueryRows {
  /** Column names in result order, when the source reports them. */
  columns?: string[];
  rows: Array<Record<string, unknown>>;
}

export interface PipelineSources {
  /**
   * Every page of one API stream, in order. Ending normally means the stream is
   * complete; an early stop (rate limit, page cap, network) must throw.
   */
  readStream(source: string, stream: string, options: { signal: AbortSignal; stepId: string }): AsyncIterable<FetchPage>;
  /** One read-only SELECT on a Postgres source, capped at `maxRows + 1` rows. */
  query(source: string, sql: string, params: unknown[], options: { maxRows: number; signal: AbortSignal; stepId: string }): Promise<QueryRows>;
  /** One read-only aggregation on a MongoDB source, capped at `maxRows + 1` documents. */
  aggregate(source: string, input: { database?: string | undefined; collection: string; pipeline: Array<Record<string, unknown>> }, options: { maxRows: number; signal: AbortSignal; stepId: string }): Promise<QueryRows>;
}

/** Thrown by a source when a stream could not be read to the end. */
export class IncompleteFetchError extends Error {
  readonly reason: 'rate_limited' | 'page_limit' | 'network' | 'auth' | 'other';
  constructor(reason: IncompleteFetchError['reason'], message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Recorded inputs, the conformance suite's format:
 * - `streams["<source>.<stream>"]`: pages of provider records, plus `complete: false`
 *   to simulate a read that stopped early (rate limited);
 * - `queries["<source>.<stepId>"]`: the rows a query step returns.
 */
export interface RecordedInputs {
  streams?: Record<string, { pages: unknown[][]; complete?: boolean; deleted?: string }>;
  queries?: Record<string, { rows: Array<Record<string, unknown>>; columns?: string[] }>;
}

export function recordedSources(inputs: RecordedInputs): PipelineSources {
  return {
    async *readStream(source, stream, { signal }) {
      const rec = inputs.streams?.[`${source}.${stream}`];
      if (!rec) throw new Error(`no recorded stream ${source}.${stream}`);
      for (const page of rec.pages) {
        signal.throwIfAborted();
        yield {
          records: page.map((raw) => ({
            raw,
            deleted: rec.deleted ? (raw as Record<string, unknown> | null)?.[rec.deleted] === true : false,
          })),
        };
      }
      if (rec.complete === false) throw new IncompleteFetchError('rate_limited', `${source}.${stream}: rate limited before the last page`);
    },
    async query(source, _sql, _params, { maxRows, stepId }) {
      const rec = inputs.queries?.[`${source}.${stepId}`];
      if (!rec) throw new Error(`no recorded query ${source}.${stepId}`);
      return { ...(rec.columns ? { columns: rec.columns } : {}), rows: rec.rows.slice(0, maxRows + 1) };
    },
    async aggregate(source, _input, { maxRows, stepId }) {
      const rec = inputs.queries?.[`${source}.${stepId}`];
      if (!rec) throw new Error(`no recorded query ${source}.${stepId}`);
      return { ...(rec.columns ? { columns: rec.columns } : {}), rows: rec.rows.slice(0, maxRows + 1) };
    },
  };
}
