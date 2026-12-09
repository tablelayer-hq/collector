import { readFile } from 'node:fs/promises';
import type { Connector, ExtractOptions, RawSource, TestReport } from './types.ts';

// Snowflake and BigQuery run from recorded, synthetic catalog responses until live
// accounts exist. A recording is the RawSource the live connector would build
// from INFORMATION_SCHEMA; the live drivers plug in behind the same interface.

export class RecordedConnector implements Connector {
  readonly kind: 'snowflake' | 'bigquery';
  readonly dialect: 'snowflake' | 'bigquery';
  private readonly path: string;

  constructor(kind: 'snowflake' | 'bigquery', recordingPath: string) {
    this.kind = kind;
    this.dialect = kind;
    this.path = recordingPath;
  }

  async test(): Promise<TestReport> {
    return { connected: true, features: { catalog: true, scan: false, usage: false, explain: false }, missingGrants: ['live connection (recorded fixture only)'] };
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const source = JSON.parse(await readFile(this.path, 'utf8')) as RawSource;
    const starts = (path: string[], p: string[]) => p.every((seg, i) => path[i] === seg);
    const keep = (path: string[]) =>
      !(options.exclude ?? []).some((p) => starts(path, p)) && (!options.include?.length || options.include.some((p) => starts(path, p)));
    return {
      ...source,
      namespaces: source.namespaces.filter((n) => keep(n.path)),
      datasets: source.datasets.filter((d) => keep(d.namespace)),
      failedNamespaces: source.failedNamespaces ?? [],
    };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    if (this.kind === 'snowflake') {
      return [
        'CREATE ROLE METADATA_COLLECTOR;',
        'GRANT USAGE ON WAREHOUSE :warehouse TO ROLE METADATA_COLLECTOR;',
        'GRANT USAGE ON DATABASE :database TO ROLE METADATA_COLLECTOR;',
        'GRANT USAGE ON ALL SCHEMAS IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
        'GRANT REFERENCES ON ALL TABLES IN DATABASE :database TO ROLE METADATA_COLLECTOR;',
        ...(mode === 'scan' ? ['GRANT SELECT ON ALL TABLES IN DATABASE :database TO ROLE METADATA_COLLECTOR;'] : []),
      ].join('\n');
    }
    return [
      '# BigQuery: grant on the project or dataset',
      'roles/bigquery.metadataViewer',
      'roles/bigquery.resourceViewer',
      ...(mode === 'scan' ? ['roles/bigquery.dataViewer', 'roles/bigquery.jobUser'] : []),
    ].join('\n');
  }

  async close(): Promise<void> {}
}
