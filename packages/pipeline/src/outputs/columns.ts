import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';

// Column rules every writer shares, so a metric looks the same in a Parquet file, a SQL
// table, a Power BI table and an Excel sheet. A result column's type is the DuckDB type
// of the report table; it maps to one of eight output types:
//
// | DuckDB                                 | output    | value in the result         |
// | -------------------------------------- | --------- | --------------------------- |
// | TINYINT … BIGINT, U…INT                | integer   | number                      |
// | HUGEINT, UHUGEINT                      | integer   | number, or a string past 2^53 |
// | FLOAT, DOUBLE                          | double    | number                      |
// | DECIMAL(p,s)                           | decimal   | string, or number           |
// | BOOLEAN                                | boolean   | boolean                     |
// | DATE                                   | date      | ISO string                  |
// | TIMESTAMP[_S/_MS/_NS], … WITH TIME ZONE | timestamp | ISO string, UTC             |
// | JSON                                   | json      | string                      |
// | anything else                          | text      | string                      |
//
// Names are the report's column names (lower-case identifiers). Labels, when the report
// has them, are the header in Excel and the column names in Power BI.

export type OutputType = 'text' | 'integer' | 'double' | 'decimal' | 'boolean' | 'date' | 'timestamp' | 'json';

export interface OutputColumn {
  name: string;
  /** Header for people: the report label, else the name. */
  title: string;
  type: OutputType;
  /** The DuckDB type as the run reported it. */
  duckType: string;
  /** DECIMAL precision and scale. */
  precision?: number;
  scale?: number;
  /** HUGEINT and UHUGEINT: values past 2^53 come as strings. */
  wide?: boolean;
  /** TIMESTAMP WITH TIME ZONE. */
  zoned?: boolean;
}

const COLUMN_NAME = /^[a-z][a-z0-9_]{0,62}$/;

export function outputType(duckType: string): Omit<OutputColumn, 'name' | 'title' | 'duckType'> {
  const t = duckType.trim().toUpperCase();
  if (/^U?(TINYINT|SMALLINT|INTEGER|INT|BIGINT)$/.test(t)) return { type: 'integer' };
  if (/^U?HUGEINT$/.test(t)) return { type: 'integer', wide: true };
  if (/^(FLOAT|REAL|DOUBLE)$/.test(t)) return { type: 'double' };
  const dec = /^(?:DECIMAL|NUMERIC)\((\d+),\s*(\d+)\)$/.exec(t);
  if (dec) return { type: 'decimal', precision: Number(dec[1]), scale: Number(dec[2]) };
  if (t === 'DECIMAL' || t === 'NUMERIC') return { type: 'decimal', precision: 18, scale: 3 };
  if (t === 'BOOLEAN') return { type: 'boolean' };
  if (t === 'DATE') return { type: 'date' };
  if (/^TIMESTAMP( WITH TIME ZONE|TZ)$/.test(t)) return { type: 'timestamp', zoned: true };
  if (/^TIMESTAMP(_S|_MS|_NS)?$/.test(t)) return { type: 'timestamp' };
  if (t === 'JSON') return { type: 'json' };
  return { type: 'text' };
}

/** The result's columns under the shared rules; refuses a column name that is not a plain identifier. */
export function outputColumns(result: PipelineRunResult): OutputColumn[] {
  const seen = new Set<string>();
  return result.columns.map((c) => {
    if (!COLUMN_NAME.test(c.name)) throw new Error(`result column ${JSON.stringify(c.name).slice(0, 70)} is not a plain identifier`);
    if (seen.has(c.name)) throw new Error(`result column ${c.name} appears twice`);
    seen.add(c.name);
    return { name: c.name, title: c.label?.trim() || c.name, duckType: c.type, ...outputType(c.type) };
  });
}

/**
 * A result's slug for table, file and dataset names: the pipeline id without `pl:`,
 * lower case, anything outside [a-z0-9_] as `_`, at most 48 characters, so a SQL
 * name with a prefix and a suffix stays inside Postgres' 63.
 */
export function outputSlug(pipelineId: string): string {
  const s = pipelineId.replace(/^pl:/, '').replace(/@\d+$/, '').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return (s || 'pipeline').slice(0, 48);
}

/** A cell as a JS value of its output type: numbers as numbers where exact, else strings. */
export function cellValue(v: string | number | boolean | null, col: OutputColumn): string | number | boolean | null {
  if (v === null) return null;
  switch (col.type) {
    case 'integer':
      if (typeof v === 'number') return v;
      // A HUGEINT past 2^53 stays a string, so no digit is lost.
      return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
    case 'double':
      return Number(v);
    case 'decimal':
      return typeof v === 'number' ? v : String(v);
    case 'boolean':
      return typeof v === 'boolean' ? v : v === 'true' || v === 1;
    default:
      return typeof v === 'string' ? v : String(v);
  }
}

/** The ledger facts a destination keeps next to the result: counts and status only. */
export interface RunSummary {
  run: string;
  pipeline: string;
  version: number;
  status: PipelineRunLedger['status'];
  rows: number;
  columns: number;
  warnings: number;
  startedAt: string;
  finishedAt: string;
}

export function runSummary(result: PipelineRunResult, ledger: PipelineRunLedger, pipeline: { id: string; version: number }): RunSummary {
  return {
    run: ledger.run,
    pipeline: pipeline.id,
    version: pipeline.version,
    status: ledger.status,
    rows: result.rows.length,
    columns: result.columns.length,
    warnings: ledger.warnings,
    startedAt: ledger.startedAt,
    finishedAt: ledger.finishedAt,
  };
}
