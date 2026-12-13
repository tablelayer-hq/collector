import { readFileSync } from 'node:fs';
import type { SourceConfig } from './config.ts';

// The network origins a source connects to, for the egress log: host and port only,
// never a path, query, user name or password. API sources are left out; their requests
// already pass the connector kit's egress policy.

export interface SourceOrigin {
  host: string;
  /** null when the driver resolves it (a mongodb+srv record). */
  port: number | null;
}

const DEFAULT_PORT: Record<string, number> = { 'https:': 443, 'http:': 80, postgres: 5432, postgresql: 5432, redshift: 5439, mysql: 3306, mongodb: 27017 };

function httpOrigin(url: string): SourceOrigin {
  const u = new URL(url);
  return { host: u.hostname, port: u.port ? Number(u.port) : DEFAULT_PORT[u.protocol]! };
}

/**
 * Hosts of a driver connection string, in URL form (`scheme://user:pass@h1:p1,h2/db?…`)
 * or libpq key/value form (`host=… port=…`). Only the authority is read, so credentials
 * in the string never reach the result.
 */
export function connectionOrigins(connection: string, defaultPort: number | null): SourceOrigin[] {
  const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(connection);
  if (url) {
    const authority = url[2]!.slice(url[2]!.lastIndexOf('@') + 1);
    const srv = url[1]!.toLowerCase().endsWith('+srv');
    return authority
      .split(',')
      .filter(Boolean)
      .map((hp) => {
        const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(decodeURIComponent(hp));
        return { host: (m?.[1] ?? hp).replace(/^\[|\]$/g, ''), port: m?.[2] ? Number(m[2]) : srv ? null : defaultPort };
      });
  }
  const kv = (key: string) => new RegExp(`(?:^|\\s)${key}\\s*=\\s*'?([^\\s']+)`).exec(connection)?.[1];
  const hosts = (kv('host') ?? 'localhost').split(',');
  const ports = (kv('port') ?? '').split(',');
  return hosts.map((host, i) => ({ host, port: ports[i] || ports[0] ? Number(ports[i] || ports[0]) : defaultPort }));
}

export function sourceOrigins(source: SourceConfig): SourceOrigin[] {
  switch (source.kind) {
    case 'snowflake':
      if (source.recording) return [];
      return [httpOrigin(source.baseUrl ?? `https://${source.account!.replace(/_/g, '-')}.snowflakecomputing.com`)];
    case 'bigquery': {
      if (source.recording) return [];
      const out = [httpOrigin(source.baseUrl ?? 'https://bigquery.googleapis.com')];
      // A service account also exchanges its key for tokens at the key's token endpoint.
      if (source.auth?.type === 'serviceAccount') {
        let tokenUri: string | undefined;
        try {
          tokenUri = (JSON.parse(source.auth.credentials ?? readFileSync(source.auth.credentialsPath!, 'utf8')) as { token_uri?: string }).token_uri;
        } catch {
          // An unreadable key fails at connect time with its own error.
        }
        out.push(httpOrigin(tokenUri ?? 'https://oauth2.googleapis.com'));
      }
      return out;
    }
    case 'databricks':
      return [httpOrigin(source.host)];
    case 'clickhouse':
      return [httpOrigin(source.url)];
    case 'postgres':
      return connectionOrigins(source.connection, DEFAULT_PORT['postgres']!);
    case 'redshift':
      return connectionOrigins(source.connection, DEFAULT_PORT['redshift']!);
    case 'mysql':
      return connectionOrigins(source.connection, DEFAULT_PORT['mysql']!);
    case 'mongodb':
      return connectionOrigins(source.connection, DEFAULT_PORT['mongodb']!);
    case 'sqlserver':
      return [{ host: source.host, port: source.port }];
    case 'api':
      return [];
  }
}
