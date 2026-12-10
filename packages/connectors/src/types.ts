import type { Dialect, LogicalType, SourceKind } from '@ctx/protocol';
import type { RawField } from '@ctx/policy';

// Connector contract. Raw shapes never leave the collector: the
// payload builder passes every field through the redactor first.

export interface RawDataset {
  namespace: string[];
  name: string;
  kind: 'table' | 'view' | 'materialized_view' | 'external' | 'model' | 'other';
  rowCount: number | null;
  rowCountQuality: 'exact' | 'sampled' | 'estimated' | null;
  comment: string | null;
  freshnessAt: string | null;
  keys: {
    primary: string[];
    unique: string[][];
    foreign: Array<{ fields: string[]; refNamespace: string[]; ref: string; refFields: string[] }>;
  };
  fields: RawField[];
}

export interface DatasetRef {
  namespace: string[];
  name: string;
}

export interface RawLineage {
  from: DatasetRef;
  to: DatasetRef;
  via: 'dbt' | 'view' | 'query_log' | 'other';
  fields: Array<{ from: string; to: string; transform?: string }>;
}

export interface RawUsage {
  dataset: DatasetRef;
  queries30d: number;
  fieldsUsed: Record<string, number>;
  joins: Array<{ with: DatasetRef; on: Array<[string, string]>; count: number }>;
  aggregates: Array<{ fn: string; field: string; filterFields: string[]; count: number }>;
}

export interface ModelJoin {
  /** The referencing side (many). */
  left: DatasetRef;
  right: DatasetRef;
  on: Array<[string, string]>;
}

export interface RawArtifact {
  tool: 'dbt' | 'saved_query' | 'prompt_file' | 'lookml' | 'cube' | 'powerbi' | 'metric_view' | 'bi' | 'other';
  path: string;
  name: string;
  sql: string | null;
  refs: DatasetRef[];
  description: string | null;
  joins?: ModelJoin[];
}

export interface RawSource {
  namespaces: Array<{ path: string[]; comment: string | null }>;
  datasets: RawDataset[];
  lineage: RawLineage[];
  usage: RawUsage[];
  artifacts: RawArtifact[];
  /** Warehouse roles allowed to read each dataset, where the connector can tell. */
  grants?: Array<{ role: string; dataset: DatasetRef }>;
  /** Namespaces that failed to extract; the snapshot is then marked incomplete. */
  failedNamespaces: string[][];
}

export interface ExtractOptions {
  profile: 'catalog' | 'scan';
  scanAllowed: boolean;
  include?: string[][];
  exclude?: string[][];
}

export interface TestReport {
  connected: boolean;
  features: Record<'catalog' | 'scan' | 'usage' | 'explain', boolean>;
  missingGrants: string[];
  /** Why the connection failed: `auth`, `timeout`, `permission`, `network` or `other`. */
  errorClass?: string;
  /** What weakens the connection's security (no TLS, unverified TLS, key retrieval without TLS), shown by `collector test`. */
  warnings?: string[];
}

/**
 * Time limits of a source connection. A source that stops answering fails the call
 * with error class `timeout` instead of holding the collector.
 */
export interface SourceTimeouts {
  /** Opening a connection, including the login handshake. */
  connectTimeoutMs?: number | undefined;
  /** One statement or API request; server-side where the source supports it, with a client-side guard. */
  statementTimeoutMs?: number | undefined;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_STATEMENT_TIMEOUT_MS = 120_000;
/** Extra time the client-side guard waits after the server-side statement timeout. */
export const CLIENT_TIMEOUT_GRACE_MS = 5_000;

export interface JoinEvidenceInput {
  left: { dataset: DatasetRef; fields: string[] };
  right: { dataset: DatasetRef; fields: string[] };
  sampleSize: number;
  seed: number;
}

export interface JoinEvidence {
  containment: number;
  sampleSize: number;
  matched: number;
  targetUniqueness: number;
  quality: 'exact' | 'sampled';
}

export interface SqlValidation {
  status: 'pass' | 'fail';
  errorClass?: 'syntax' | 'unknown_object' | 'permission' | 'type' | 'timeout' | 'other';
  message?: string;
  referenced: { datasets: string[]; fields: string[] };
}

export interface Connector {
  readonly kind: SourceKind;
  readonly dialect: Dialect | null;
  test(): Promise<TestReport>;
  extract(options: ExtractOptions): Promise<RawSource>;
  joinEvidence?(input: JoinEvidenceInput): Promise<JoinEvidence>;
  validateSql?(sql: string, timeoutMs: number): Promise<SqlValidation>;
  grantsScript(mode: 'catalog' | 'scan'): string;
  close(): Promise<void>;
}

export function logicalTypeOf(nativeType: string): LogicalType {
  const t = nativeType.toLowerCase();
  if (/^(tinyint|smallint|integer|int|int2|int4|int8|bigint|serial|bigserial|byte|short|long|int64)\b/.test(t) || /^number\(\d+,\s*0\)/.test(t)) return 'integer';
  if (/^(numeric|decimal|real|double|float|float4|float8|float64|number|bignumeric)\b/.test(t)) return 'number';
  if (/^bool/.test(t)) return 'boolean';
  if (/^date$/.test(t)) return 'date';
  if (/^(timestamp|datetime)/.test(t)) return 'timestamp';
  if (/^(time|timetz)\b/.test(t)) return 'time';
  if (/^uuid/.test(t)) return 'uuid';
  if (/^(json|jsonb|variant|object|struct|map|super)\b/.test(t)) return 'json';
  if (/^(bytea|blob|binary|bytes|varbinary|varbyte)/.test(t)) return 'binary';
  if (/(\[\]|^array)/.test(t)) return 'array';
  if (/^(text|char|character|varchar|string|citext|name|bpchar)/.test(t)) return 'string';
  return 'other';
}
