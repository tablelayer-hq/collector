import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { hostForbidden, isLoopbackOrigin } from './guard.ts';

// Result destinations. A result holds values, so it goes only to destinations an
// admin configured in this install (rule R12): each destination kind has one writer,
// each kind is off until the install turns it on, a writer may send only to the
// origins it was configured with, never to the control plane or the product's own
// hosts, and a Microsoft-cloud writer only into the licence's tenant.

export type DestinationKind = 'local' | 'blob' | 'excel' | 'sql' | 'powerbi' | 'fabric' | 'sharepoint';

export interface WriteContext {
  pipeline: { id: string; version: number };
  signal: AbortSignal;
}

export interface WriteReceipt {
  destination: string;
  kind: DestinationKind;
  /** Where it landed: a path, or a URL inside the customer's perimeter. Never sent to a non-local host. */
  location: string;
  rows: number;
}

export interface OutputWriter {
  readonly kind: DestinationKind;
  /**
   * Where this writer sends results: `https://host[:port]` for HTTP APIs,
   * `postgres://host:port` or `sqlserver://host:port` for databases. The registry
   * refuses a writer with an origin on a forbidden host; a writer that writes files
   * returns none.
   */
  origins(): string[];
  /** Microsoft-cloud writers: the tenant their access token is for, checked against the licence's. */
  tenantId?: (() => Promise<string>) | undefined;
  write(result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt>;
}

export class DestinationError extends Error {
  readonly code: 'not_configured' | 'disabled' | 'not_allowed' | 'tenant_mismatch' | 'write_failed';
  constructor(code: DestinationError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export interface RegistryOptions {
  /** The licence's tenant id; Microsoft-cloud destinations must write into this tenant only. */
  licenceTenantId?: string | undefined;
  /** Destination kinds this install has turned on; `local` is always on. Unset: every kind. */
  enabledKinds?: readonly DestinationKind[] | undefined;
  /** Hosts no result may go to, with their subdomains: the control plane and the product's own domain. */
  forbiddenHosts?: readonly string[] | undefined;
}

/** The destinations configured in this install, by name. */
export class DestinationRegistry {
  private readonly writers: ReadonlyMap<string, OutputWriter>;
  private readonly options: RegistryOptions;

  constructor(writers: Record<string, OutputWriter>, options: RegistryOptions = {}) {
    this.writers = new Map(Object.entries(writers));
    this.options = options;
  }

  names(): string[] {
    return [...this.writers.keys()];
  }

  /** Every host a configured destination may receive results on (for the transport). */
  allowedOrigins(): string[] {
    return [...new Set([...this.writers.values()].flatMap((w) => w.origins()))];
  }

  /**
   * The writers for a pipeline's destinations. Refuses a name this install does not
   * have, a kind it has not turned on, and a writer aimed at a forbidden host or at
   * plain HTTP off the local machine.
   */
  resolve(names: string[]): Array<[string, OutputWriter]> {
    const missing = names.filter((n) => !this.writers.has(n));
    if (missing.length) throw new DestinationError('not_configured', `destinations not configured on this collector: ${missing.join(', ')}`);
    return names.map((n) => {
      const writer = this.writers.get(n)!;
      const enabled = this.options.enabledKinds;
      if (writer.kind !== 'local' && enabled && !enabled.includes(writer.kind)) throw new DestinationError('disabled', `destination ${n}: ${writer.kind} destinations are turned off on this collector`);
      for (const origin of writer.origins()) {
        const url = new URL(origin);
        if (hostForbidden(url.host, this.options.forbiddenHosts ?? [])) throw new DestinationError('not_allowed', `destination ${n} points at ${url.hostname}, which may not receive results`);
        if (url.protocol === 'http:' && !isLoopbackOrigin(origin)) throw new DestinationError('not_allowed', `destination ${n} uses plain http to ${url.hostname}`);
      }
      return [n, writer];
    });
  }

  /**
   * Writes the result to each destination in turn. Every destination is checked
   * (configuration, kind, hosts, token tenant) before the first one receives anything.
   */
  async writeAll(names: string[], result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt[]> {
    const writers = await this.preflight(names);
    const receipts: WriteReceipt[] = [];
    for (const [name, writer] of writers) receipts.push({ ...(await writer.write(result, ledger, ctx)), destination: name });
    return receipts;
  }

  /**
   * Every check short of writing: configuration, kind, hosts and token tenants. The
   * collector runs it before reading any source, and `writeAll` again before writing.
   */
  async preflight(names: string[]): Promise<Array<[string, OutputWriter]>> {
    const writers = this.resolve(names);
    for (const [name, writer] of writers) {
      if (!writer.tenantId) continue;
      const tenant = (await writer.tenantId().catch((err: unknown) => {
        throw new DestinationError('write_failed', `destination ${name}: no access token (${(err as Error).message.slice(0, 200)})`);
      })).toLowerCase();
      const licence = this.options.licenceTenantId?.toLowerCase();
      if (!licence || !tenant || tenant !== licence) throw new DestinationError('tenant_mismatch', `destination ${name} writes to another tenant than the licence's`);
    }
    return writers;
  }
}
