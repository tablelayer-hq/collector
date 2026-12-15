import type { GuardName, GuardStatus, StepLedger } from '@ctx/protocol';

// The row ledger of one step. Every number here is a count the runner measured with
// its own query, so `rows_in + Σ added = rows_out + Σ dropped` is a real check, not
// a subtraction. Only counts, ratios, guard names and fixed-template text go in:
// row values never do. Values a person needs to see (the unknown categories of a
// domain guard, a source's error text) go to the run's local diagnostics instead.

export type Severity = 'fail' | 'warn';

/** A guard (or a hard rule) failed with severity `fail`: the run stops, with no result. */
export class GuardFailure extends Error {
  readonly step: string;
  readonly guard: GuardName | undefined;
  readonly code: string;
  constructor(step: string, guard: GuardName | undefined, code: string, message: string) {
    super(message);
    this.step = step;
    this.guard = guard;
    this.code = code;
  }
}

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(3));

export class StepRecorder {
  readonly id: string;
  readonly ledger: StepLedger;
  /** Values for the person running it; never leaves the local result. */
  readonly diagnostics: Record<string, unknown> = {};
  private readonly started = Date.now();
  private readonly warnings: string[] = [];

  private readonly defaultSeverity: Severity;

  constructor(id: string, op: StepLedger['op'], defaultSeverity: Severity) {
    this.id = id;
    this.defaultSeverity = defaultSeverity;
    this.ledger = { op, rows_in: 0, rows_out: 0, dropped: {}, added: {}, counts: {}, ratios: {}, conservation: 'holds', guards: {}, ms: 0 };
  }

  drop(reason: string, n: number): void {
    if (n > 0) this.ledger.dropped[reason] = (this.ledger.dropped[reason] ?? 0) + n;
  }

  add(reason: string, n: number): void {
    if (n > 0) this.ledger.added[reason] = (this.ledger.added[reason] ?? 0) + n;
  }

  count(name: string, n: number): void {
    this.ledger.counts[name] = n;
  }

  ratio(name: string, r: number): void {
    this.ledger.ratios[name] = Math.round(r * 1e6) / 1e6;
  }

  /**
   * Records a guard outcome. `ok` false fails the run when the guard's severity is
   * `fail`; `message` is a template filled with numbers only.
   */
  guard(name: GuardName, ok: boolean, declared: { severity?: Severity | undefined } | undefined, code: string, message: string, severity?: Severity): void {
    const sev = severity ?? declared?.severity ?? this.defaultSeverity;
    message = ledgerText(message);
    const status: GuardStatus = ok ? 'pass' : sev === 'fail' ? 'fail' : 'warn';
    const prev = this.ledger.guards[name];
    if (!prev || prev === 'pass' || (prev === 'warn' && status === 'fail')) this.ledger.guards[name] = status;
    if (status === 'warn') this.warnings.push(message);
    if (status === 'fail') throw new GuardFailure(this.id, name, code, message);
  }

  /** A guard that passed and reports what it measured. */
  passed(name: GuardName): void {
    this.ledger.guards[name] ??= 'pass';
  }

  /** Checks `rows_in + Σ added = rows_out + Σ dropped` with the counts recorded so far. */
  conserve(severity: Severity): void {
    const l = this.ledger;
    const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
    const holds = l.rows_in + sum(l.added) === l.rows_out + sum(l.dropped);
    l.conservation = holds ? 'holds' : 'violated';
    if (!holds) this.guard('rowConservation', false, undefined, 'rows_unaccounted', `rowConservation: ${l.rows_in} in + ${sum(l.added)} added <> ${l.rows_out} out + ${sum(l.dropped)} dropped`, severity);
  }

  /** Conservation by an independent count (aggregate: rows grouped; join: left rows kept). */
  conserveBy(holds: boolean, severity: Severity, detail: string): void {
    this.ledger.conservation = holds ? 'holds' : 'violated';
    if (!holds) this.guard('rowConservation', false, undefined, 'rows_unaccounted', `rowConservation: ${detail}`, severity);
  }

  finish(): StepLedger {
    this.ledger.ms = Date.now() - this.started;
    if (this.warnings.length) this.ledger.warning = this.warnings.join(', ').slice(0, 300);
    return this.ledger;
  }

  get warningCount(): number {
    return this.warnings.length;
  }
}

export const rate = (num: number, den: number): number => (den === 0 ? 1 : num / den);
export { fmt };

/** Keeps ledger text inside its schema's character set (templates use only these): no quotes, no @. */
export const ledgerText = (s: string): string => s.replace(/[^A-Za-z0-9_ .,:;()%≥≤<>=+\-/[\]]/g, ' ').slice(0, 300) || 'failed';
