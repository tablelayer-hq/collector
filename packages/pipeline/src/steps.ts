import { queryOne } from '@ctx/connector-kit';
import type { ColumnType, PipelineExpr, PipelineStep, StepOf } from '@ctx/protocol';
import { GuardFailure, fmt, rate, type Severity, type StepRecorder } from './ledger.ts';
import type { Plan } from './plan.ts';
import type { PipelineSession } from './session.ts';
import { IncompleteFetchError, type PipelineSources } from './sources.ts';
import { castText, col, compileExpr, compileValue, exprFields, lit, qi, sqlShapeProblem, tri } from './sql.ts';

// One executor per step type. Each builds the step's table (named after the step id)
// in the run's DuckDB session and measures its row ledger with separate counting
// queries. Internal tables start with `__`, which a step id cannot.

export interface StepContext {
  session: PipelineSession;
  plan: Plan;
  sources: PipelineSources;
  signal: AbortSignal;
  rec: StepRecorder;
  maxRows: number;
  conservation: Severity;
}

const tmp = (step: string, what: string) => qi(`__${what}_${step}`);

/** A provider or database value as text for the staging table; NULL stays NULL. */
export function asText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof (v as { toHexString?: unknown }).toHexString === 'function') return (v as { toHexString(): string }).toHexString();
  return JSON.stringify(v);
}

function fail(ctx: StepContext, code: string, message: string, guard?: Parameters<StepRecorder['guard']>[0]): never {
  throw new GuardFailure(ctx.rec.id, guard, code, message);
}

/** Staged text rows to the declared types, counting values that did not convert. */
async function typeStaged(ctx: StepContext, staged: string, columns: Array<{ name: string; type: ColumnType }>, extra: string[] = []): Promise<{ table: string; failedCasts: number }> {
  const { session, rec } = ctx;
  const typed = tmp(rec.id, 'typed');
  const casts = columns.map((c, i) => ({ c, raw: `__t.${qi(`c${i}`)}`, expr: castText(`__t.${qi(`c${i}`)}`, c.type) }));
  const counts = casts.length
    ? await session.counts(`SELECT ${casts.map((x, i) => `count(*) FILTER (WHERE ${x.raw} IS NOT NULL AND ${x.expr} IS NULL) AS f${i}`).join(', ')} FROM ${qi(staged)} __t`)
    : {};
  const perColumn: Record<string, number> = {};
  let failedCasts = 0;
  casts.forEach((x, i) => {
    const n = counts[`f${i}`] ?? 0;
    failedCasts += n;
    if (n) perColumn[x.c.name] = n;
  });
  if (failedCasts) rec.diagnostics['failedCastsByColumn'] = perColumn;
  await session.run(`CREATE TEMP TABLE ${typed} AS SELECT ${[...casts.map((x) => `${x.expr} AS ${qi(x.c.name)}`), ...extra].join(', ')} FROM ${qi(staged)} __t`);
  return { table: typed, failedCasts };
}

function typesGuard(ctx: StepContext, failedCasts: number, declared: { severity?: Severity | undefined } | undefined): void {
  ctx.rec.count('failed_casts', failedCasts);
  // Failed casts are always reported; a declared `types` guard decides whether they fail the run.
  ctx.rec.guard('types', failedCasts === 0, declared, 'failed_casts', `types: ${failedCasts} values did not convert`, declared ? undefined : 'warn');
}

async function uniqueGuard(ctx: StepContext, table: string, guard: { key: string[]; severity?: Severity | undefined } | undefined): Promise<void> {
  if (!guard) return;
  const keys = guard.key.map(col).join(', ');
  const c = await ctx.session.counts(
    `SELECT count(*) AS dup_keys, coalesce(sum(n), 0) AS dup_rows FROM (SELECT ${keys}, count(*) AS n FROM ${qi(table)} __t WHERE ${guard.key.map((k) => `${col(k)} IS NOT NULL`).join(' AND ')} GROUP BY ALL HAVING count(*) > 1)`,
  );
  ctx.rec.count('duplicate_keys', c['dup_keys'] ?? 0);
  ctx.rec.count('duplicate_rows', c['dup_rows'] ?? 0);
  ctx.rec.guard('unique', (c['dup_keys'] ?? 0) === 0, guard, 'duplicate_keys', `unique: ${c['dup_keys']} keys occur more than once`);
}

/** Opens the staging table and returns a row sink. */
async function stage(ctx: StepContext, width: number): Promise<{ name: string; push(row: Array<string | null>): void; close(): void }> {
  const name = `__raw_${ctx.rec.id}`;
  const cols = Array.from({ length: width }, (_, i) => `c${i}`);
  await ctx.session.run(`CREATE TEMP TABLE ${qi(name)} (${[...cols.map((c) => `${qi(c)} VARCHAR`), '"__deleted" BOOLEAN'].join(', ')})`);
  const appender = await ctx.session.conn.createAppender(name);
  return {
    name,
    push(row) {
      for (let i = 0; i < width; i++) {
        const v = row[i];
        if (v === null || v === undefined) appender.appendNull();
        else appender.appendVarchar(v);
      }
      const del = row[width];
      appender.appendBoolean(del === 'true');
      appender.endRow();
    },
    close() {
      appender.flushSync();
      appender.closeSync();
    },
  };
}

export async function runFetch(s: StepOf<'fetch'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const columns = Object.entries(s.columns).map(([path, c]) => ({ path, name: c.name, type: c.type }));
  if (new Set(columns.map((c) => c.name)).size !== columns.length) fail(ctx, 'duplicate_column', 'fetch: two paths map to the same column');
  const sink = await stage(ctx, columns.length);
  let read = 0;
  let pages = 0;
  try {
    for await (const page of ctx.sources.readStream(s.source, s.stream, { signal: ctx.signal, stepId: s.id })) {
      pages++;
      for (const r of page.records) {
        if (++read > ctx.maxRows) fail(ctx, 'max_rows', `limits: more than ${ctx.maxRows} rows`, 'limits');
        sink.push([...columns.map((c) => asText(queryOne(r.raw, c.path))), r.deleted ? 'true' : 'false']);
      }
    }
  } catch (err) {
    sink.close();
    if (err instanceof GuardFailure) throw err;
    rec.count('pages', pages);
    rec.count('records_read', read);
    rec.ledger.complete = false;
    rec.diagnostics['error'] = err instanceof Error ? err.message : String(err);
    const reason = err instanceof IncompleteFetchError ? err.reason : ctx.signal.aborted ? 'timeout' : 'fetch_failed';
    // A partial stream is never a result, whatever the declared severity.
    rec.guard('completeness', false, s.guards.completeness, reason, `completeness: the stream stopped after ${pages} pages (${reason})`, 'fail');
  }
  sink.close();
  rec.count('pages', pages);
  rec.ledger.complete = true;
  rec.passed('completeness');
  rec.ledger.rows_in = read;

  const { table: typed, failedCasts } = await typeStaged(ctx, sink.name, columns, ['__t."__deleted" AS "__deleted"']);
  const conds: string[] = [];
  const counters: string[] = [];
  if (s.deleted === 'drop') {
    counters.push(`count(*) FILTER (WHERE __t."__deleted") AS deleted`);
    conds.push('NOT __t."__deleted"');
  } else {
    counters.push(`count(*) FILTER (WHERE __t."__deleted") AS deleted_kept`);
  }
  const window = ctx.plan.windows[s.id];
  if (window && s.since) {
    const f = col(s.since.field);
    const inWin = `(${f} >= TIMESTAMPTZ ${lit(window.from.toISOString())} AND ${f} < TIMESTAMPTZ ${lit(window.to.toISOString())})`;
    const before = conds.length ? conds.join(' AND ') : 'TRUE';
    counters.push(`count(*) FILTER (WHERE ${before} AND ${f} IS NULL) AS null_window_field`);
    counters.push(`count(*) FILTER (WHERE ${before} AND ${f} IS NOT NULL AND NOT ${inWin}) AS out_of_window`);
    conds.push(inWin);
    rec.ledger.window = { from: window.from.toISOString(), to: window.to.toISOString() };
  }
  if (s.where) {
    const p = compileExpr(s.where, ctx.plan.params);
    const before = conds.length ? conds.join(' AND ') : 'TRUE';
    counters.push(`count(*) FILTER (WHERE ${before} AND ${tri(p)} = 0) AS predicate_false`);
    counters.push(`count(*) FILTER (WHERE ${before} AND ${tri(p)} IS NULL) AS null_predicate`);
    conds.push(`${tri(p)} = 1`);
  }
  const c = counters.length ? await session.counts(`SELECT ${counters.join(', ')} FROM ${typed} __t`) : {};
  for (const [k, v] of Object.entries(c)) {
    if (k === 'deleted_kept') rec.count('deleted', v);
    else rec.drop(k, v);
  }
  const keep = columns.map((x) => col(x.name));
  if (s.deleted === 'keep') keep.push('__t."__deleted" AS "_deleted"');
  await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT ${keep.join(', ')} FROM ${typed} __t WHERE ${conds.length ? conds.join(' AND ') : 'TRUE'}`);
  rec.ledger.rows_out = await session.count(s.id);
  rec.conserve(ctx.conservation);
  typesGuard(ctx, failedCasts, s.guards.types);
  await uniqueGuard(ctx, s.id, s.guards.unique);
}

export async function runQuery(s: StepOf<'query'>, ctx: StepContext): Promise<void> {
  const { rec } = ctx;
  const params = s.params.map((p) => (typeof p === 'object' ? ctx.plan.params[p.param]!.value : p));
  let res;
  try {
    if (s.sql) {
      const shape = sqlShapeProblem(s.sql);
      if (shape) fail(ctx, shape, 'query: NOT IN over a subquery loses every row when the subquery has a NULL; use an anti-join');
      res = await ctx.sources.query(s.source, s.sql, params, { maxRows: ctx.maxRows, signal: ctx.signal, stepId: s.id });
    } else {
      res = await ctx.sources.aggregate(s.source, { database: s.database, collection: s.collection!, pipeline: s.pipeline ?? [] }, { maxRows: ctx.maxRows, signal: ctx.signal, stepId: s.id });
    }
  } catch (err) {
    if (err instanceof GuardFailure) throw err;
    rec.diagnostics['error'] = err instanceof Error ? err.message : String(err);
    fail(ctx, 'query_failed', 'query: the source refused or failed the query');
  }
  if (res.rows.length > ctx.maxRows) fail(ctx, 'max_rows', `limits: more than ${ctx.maxRows} rows`, 'limits');
  const columns = Object.entries(s.columns).map(([name, c]) => ({ name, type: c.type, path: c.path }));
  const present = new Set(res.columns ?? (res.rows[0] ? Object.keys(res.rows[0]) : []));
  const missing = s.sql && present.size ? columns.filter((c) => !present.has(c.name)) : [];
  if (missing.length) {
    rec.diagnostics['missingColumns'] = missing.map((c) => c.name);
    fail(ctx, 'unknown_column', `query: ${missing.length} declared columns are not in the result`);
  }
  const sink = await stage(ctx, columns.length);
  for (const row of res.rows) sink.push([...columns.map((c) => asText(c.path ? queryOne(row, c.path) : row[c.name])), 'false']);
  sink.close();
  rec.ledger.rows_in = res.rows.length;
  const { table, failedCasts } = await typeStaged(ctx, sink.name, columns);
  await ctx.session.run(`CREATE TABLE ${qi(s.id)} AS SELECT * FROM ${table}`);
  rec.ledger.rows_out = await ctx.session.count(s.id);
  rec.conserve(ctx.conservation);
  typesGuard(ctx, failedCasts, s.guards.types);
  await uniqueGuard(ctx, s.id, s.guards.unique);
}

// Stripe's zero-decimal and three-decimal currencies.
const ZERO_DECIMAL = ['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'];
const THREE_DECIMAL = ['BHD', 'JOD', 'KWD', 'OMR', 'TND'];

export async function runNormalize(s: StepOf<'normalize'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const input = await session.columns(s.input);
  const cur = new Map(input.map((c) => [c.name, col(c.name)]));
  const order = input.map((c) => c.name);
  const changed: Array<{ key: string; expr: string }> = [];
  const failed: string[] = [];
  for (const op of s.ops) {
    const src = cur.get(op.field);
    if (!src) fail(ctx, 'unknown_column', `normalize: no column ${op.field}`);
    let out: string;
    switch (op.op) {
      case 'lower':
        out = `lower(${src})`;
        break;
      case 'trim':
        out = `trim(${src})`;
        break;
      case 'nfkc':
        out = `ctx_nfkc(CAST(${src} AS VARCHAR))`;
        break;
      case 'email_canonical':
        out = `nullif(lower(trim(ctx_nfkc(CAST(${src} AS VARCHAR)))), '')`;
        break;
      case 'cast':
        out = castText(`CAST(${src} AS VARCHAR)`, op.to);
        failed.push(`(${src} IS NOT NULL AND ${out} IS NULL)`);
        break;
      case 'minor_to_major': {
        const cy = cur.get(op.currencyField);
        if (!cy) fail(ctx, 'unknown_column', `normalize: no column ${op.currencyField}`);
        const up = `upper(CAST(${cy} AS VARCHAR))`;
        out = `(CASE WHEN ${src} IS NULL OR ${cy} IS NULL THEN NULL WHEN ${up} IN (${ZERO_DECIMAL.map(lit).join(', ')}) THEN CAST(${src} AS DOUBLE) WHEN ${up} IN (${THREE_DECIMAL.map(lit).join(', ')}) THEN CAST(${src} AS DOUBLE) / 1000 ELSE CAST(${src} AS DOUBLE) / 100 END)`;
        failed.push(`(${src} IS NOT NULL AND ${cy} IS NULL)`);
        break;
      }
      case 'tz':
        out = `timezone(${lit(op.timezone)}, ${src})`;
        break;
    }
    const target = op.as ?? op.field;
    changed.push({ key: `changed_${target}`.slice(0, 80), expr: `CAST(${out} AS VARCHAR) IS DISTINCT FROM CAST(${src} AS VARCHAR)` });
    if (!cur.has(target)) order.push(target);
    cur.set(target, out);
  }
  const c = await session.counts(
    `SELECT count(*) AS n${changed.map((x, i) => `, count(*) FILTER (WHERE ${x.expr}) AS ch${i}`).join('')}, count(*) FILTER (WHERE ${failed.length ? failed.join(' OR ') : 'FALSE'}) AS failed FROM ${qi(s.input)} __t`,
  );
  changed.forEach((x, i) => rec.count(x.key, (rec.ledger.counts[x.key] ?? 0) + (c[`ch${i}`] ?? 0)));
  rec.passed('changed');
  await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT ${order.map((n) => `${cur.get(n)} AS ${qi(n)}`).join(', ')} FROM ${qi(s.input)} __t`);
  rec.ledger.rows_in = c['n'] ?? 0;
  rec.ledger.rows_out = await session.count(s.id);
  rec.conserve(ctx.conservation);
  typesGuard(ctx, c['failed'] ?? 0, s.guards.types);
}

/** The single field a predicate filters on, for the domain guard. */
function soleField(e: PipelineExpr): string | null {
  if ('args' in e || 'arg' in e) return null;
  return e.field;
}

/** Literal values the predicate filters `field` by (in, not_in, =, <>). */
function filterValues(e: PipelineExpr, field: string): string[] {
  if ('args' in e) return e.args.flatMap((a) => filterValues(a, field));
  if ('arg' in e) return filterValues(e.arg, field);
  if (e.field !== field) return [];
  if ((e.op === 'in' || e.op === 'not_in') && 'values' in e) return e.values.map(String);
  if ((e.op === '=' || e.op === '<>') && typeof e.value !== 'object') return [String(e.value)];
  return [];
}

function fromSteps(e: PipelineExpr): Array<{ step: string; field: string }> {
  if (e.op === 'and' || e.op === 'or') return e.args.flatMap(fromSteps);
  if (e.op === 'not') return fromSteps(e.arg);
  return (e.op === 'in' || e.op === 'not_in') && 'from' in e ? [e.from] : [];
}

export async function runFilter(s: StepOf<'filter'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const input = qi(s.input);
  // Know what is in there before filtering it.
  const domain = s.guards.domain;
  if (domain) {
    const field = domain.field ?? soleField(s.predicate);
    if (!field) fail(ctx, 'domain_field_required', 'domain: set guards.domain.field for a predicate over several fields');
    const values = await session.rows(`SELECT CAST(${col(field)} AS VARCHAR) AS v, count(*) AS n FROM ${input} __t GROUP BY 1`);
    const expected = new Set(domain.expected.map(String));
    const present = new Map(values.map((r) => [r['v'] as string | null, Number(r['n'])]));
    const unknown = [...present].filter(([v]) => v !== null && !expected.has(v));
    const unknownRows = unknown.reduce((a, [, n]) => a + n, 0);
    const unused = filterValues(s.predicate, field).filter((v) => !present.has(v));
    rec.count('domain_values', [...present.keys()].filter((v) => v !== null).length);
    rec.count('unknown_values', unknown.length);
    rec.count('unknown_value_rows', unknownRows);
    rec.count('unused_filter_values', unused.length);
    rec.count('null_value_rows', present.get(null) ?? 0);
    rec.count('expected_absent', [...expected].filter((v) => !present.has(v)).length);
    rec.diagnostics['domain'] = { field, unknownValues: unknown.map(([value, rows]) => ({ value, rows })), unusedFilterValues: unused };
    rec.guard('domain', unknown.length === 0, domain, 'unknown_values', `domain: ${unknown.length} values outside the declared domain (${unknownRows} rows)`, domain.onUnknown === 'warn' ? 'warn' : undefined);
    if (domain.onUnused !== 'ignore') rec.guard('domain', unused.length === 0, domain, 'unused_filter_values', `domain: ${unused.length} filter values never occur`, domain.onUnused === 'warn' ? 'warn' : undefined);
  }
  for (const f of fromSteps(s.predicate)) {
    // Ignored, as an anti-join ignores them; SQL's NOT IN (subquery) would return no rows at all.
    rec.count('list_nulls_ignored', (rec.ledger.counts['list_nulls_ignored'] ?? 0) + (await session.count(f.step, `${col(f.field)} IS NULL`)));
  }
  const p = tri(compileExpr(s.predicate, ctx.plan.params));
  const c = await session.counts(`SELECT count(*) AS n, count(*) FILTER (WHERE ${p} = 0) AS f, count(*) FILTER (WHERE ${p} IS NULL) AS u FROM ${input} __t`);
  rec.ledger.rows_in = c['n'] ?? 0;
  const unknownRows = c['u'] ?? 0;
  if (s.nulls === 'error') rec.guard('nulls', unknownRows === 0, undefined, 'null_predicate', `nulls: ${unknownRows} rows have a NULL in the predicate`, 'fail');
  rec.drop('predicate_false', c['f'] ?? 0);
  if (s.nulls === 'keep') rec.count('kept_null_predicate', unknownRows);
  else rec.drop('null_predicate', unknownRows);
  await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT * FROM ${input} __t WHERE ${p} = 1${s.nulls === 'keep' ? ` OR ${p} IS NULL` : ''}`);
  rec.ledger.rows_out = await session.count(s.id);
  rec.conserve(ctx.conservation);
  if (s.guards.dropRate) {
    const r = rate(rec.ledger.rows_in - rec.ledger.rows_out, rec.ledger.rows_in);
    rec.ratio('drop_rate', rec.ledger.rows_in ? r : 0);
    rec.guard('dropRate', !rec.ledger.rows_in || r <= s.guards.dropRate.max, s.guards.dropRate, 'drop_rate', `dropRate ${fmt(r)} > ${s.guards.dropRate.max}`);
  }
}

export async function runJoin(s: StepOf<'join'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const lcols = await session.columns(s.left);
  const rcols = await session.columns(s.right);
  const ltype = new Map(lcols.map((c) => [c.name, c.type]));
  const rtype = new Map(rcols.map((c) => [c.name, c.type]));
  for (const k of s.on) {
    if (!ltype.has(k.left)) fail(ctx, 'unknown_column', `join: no column ${k.left} on the left`);
    if (!rtype.has(k.right)) fail(ctx, 'unknown_column', `join: no column ${k.right} on the right`);
  }
  // Key types: different types are compared as text (and reported) instead of erroring.
  const mismatched = s.on.filter((k) => ltype.get(k.left) !== rtype.get(k.right));
  rec.count('key_type_mismatches', mismatched.length);
  if (s.guards.keyTypes || mismatched.length) rec.guard('keyTypes', mismatched.length === 0, s.guards.keyTypes, 'key_types', `keyTypes: ${mismatched.length} key pairs differ in type`, s.guards.keyTypes ? undefined : 'warn');
  const asText = (k: { left: string; right: string }) => ltype.get(k.left) !== rtype.get(k.right);
  const eq = s.on.map((k) => (asText(k) ? `CAST(l.${qi(k.left)} AS VARCHAR) = CAST(r.${qi(k.right)} AS VARCHAR)` : `l.${qi(k.left)} = r.${qi(k.right)}`)).join(' AND ');
  const eqLoose = s.on.map((k) => `lower(trim(CAST(l.${qi(k.left)} AS VARCHAR))) = lower(trim(CAST(r.${qi(k.right)} AS VARCHAR)))`).join(' AND ');
  const nullKey = s.on.map((k) => `l.${qi(k.left)} IS NULL`).join(' OR ');
  const left = tmp(s.id, 'l');
  const right = qi(s.right);
  await session.run(`CREATE TEMP TABLE ${left} AS SELECT row_number() OVER () AS __lid, * FROM ${qi(s.left)}`);

  // Fan-out: the side the cardinality declares unique must be.
  const uniqueSides: Array<['left' | 'right', string, string[]]> = [];
  if (s.cardinality === 'n:1' || s.cardinality === '1:1') uniqueSides.push(['right', s.right, s.on.map((k) => k.right)]);
  if (s.cardinality === '1:n' || s.cardinality === '1:1') uniqueSides.push(['left', s.left, s.on.map((k) => k.left)]);
  let dupKeys = 0;
  for (const [side, table, keys] of uniqueSides) {
    const c = await session.counts(
      `SELECT count(*) AS k, coalesce(sum(n), 0) AS r FROM (SELECT ${keys.map(col).join(', ')}, count(*) AS n FROM ${qi(table)} __t WHERE ${keys.map((k) => `${col(k)} IS NOT NULL`).join(' AND ')} GROUP BY ALL HAVING count(*) > 1)`,
    );
    rec.count(`duplicate_keys_${side}`, c['k'] ?? 0);
    dupKeys += c['k'] ?? 0;
  }
  if (uniqueSides.length) rec.guard('fanout', dupKeys === 0, s.guards.fanout, 'duplicate_keys', `fanout: ${dupKeys} keys repeat on the side declared unique (${s.cardinality})`, s.guards.fanout ? undefined : 'warn');

  const cls = await session.counts(`SELECT count(*) AS n,
      count(*) FILTER (WHERE nk) AS null_key,
      count(*) FILTER (WHERE NOT nk AND m) AS matched,
      count(*) FILTER (WHERE NOT nk AND NOT m AND sus) AS suspected,
      count(*) FILTER (WHERE NOT nk AND NOT m AND NOT sus) AS no_match
    FROM (SELECT (${nullKey}) AS nk, EXISTS (SELECT 1 FROM ${right} r WHERE ${eq}) AS m, EXISTS (SELECT 1 FROM ${right} r WHERE ${eqLoose}) AS sus FROM ${left} l)`);
  const n = cls['n'] ?? 0;
  const matched = cls['matched'] ?? 0;
  const unmatched = { null_key: cls['null_key'] ?? 0, no_match: cls['no_match'] ?? 0, type_mismatch_suspected: cls['suspected'] ?? 0 };
  rec.ledger.rows_in = n;
  rec.count('right_rows', await session.count(s.right));
  rec.count('matched', matched);
  for (const [k, v] of Object.entries(unmatched)) rec.count(`unmatched_${k}`, v);
  const keyNulls = s.keyNulls ?? (s.type === 'inner' || s.type === 'semi' ? 'drop' : 'keep');
  if (keyNulls === 'error') rec.guard('nulls', unmatched.null_key === 0, undefined, 'null_key', `nulls: ${unmatched.null_key} left rows have a NULL key`, 'fail');
  if (unmatched.type_mismatch_suspected) rec.guard('keyTypes', false, s.guards.keyTypes, 'type_mismatch_suspected', `keyTypes: ${unmatched.type_mismatch_suspected} rows would match after trim, case or cast`, s.guards.keyTypes ? undefined : 'warn');

  // Output columns: the left's, then the right's; a right key with its left key's name is
  // the same value and left out; any other clash is prefixed with the right step's id.
  const lnames = new Set(lcols.map((c) => c.name));
  const sameKey = new Set(s.on.filter((k) => k.left === k.right).map((k) => k.right));
  const select = lcols.map((c) => (s.type === 'full' && sameKey.has(c.name) ? `COALESCE(l.${qi(c.name)}, r.${qi(c.name)}) AS ${qi(c.name)}` : `l.${qi(c.name)}`));
  if (s.type !== 'semi' && s.type !== 'anti') {
    const used = new Set(lnames);
    for (const c of rcols) {
      if (sameKey.has(c.name)) continue;
      let name = c.name;
      if (used.has(name)) name = `${s.right}_${c.name}`;
      if (used.has(name) || name.length > 63) fail(ctx, 'column_name_conflict', 'join: a right column name clashes after prefixing');
      used.add(name);
      select.push(`r.${qi(c.name)} AS ${qi(name)}`);
    }
  }
  const dropNull = keyNulls === 'drop' ? `NOT (${nullKey})` : 'TRUE';
  let from: string;
  switch (s.type) {
    case 'inner':
      from = `FROM ${left} l JOIN ${right} r ON ${eq}`;
      break;
    case 'left':
      from = `FROM ${left} l LEFT JOIN ${right} r ON ${eq} WHERE ${dropNull}`;
      break;
    case 'full':
      from = `FROM ${left} l FULL JOIN ${right} r ON ${eq} WHERE l.__lid IS NULL OR ${dropNull}`;
      break;
    case 'semi':
      from = `FROM ${left} l WHERE EXISTS (SELECT 1 FROM ${right} r WHERE ${eq})`;
      break;
    case 'anti':
      from = `FROM ${left} l WHERE NOT EXISTS (SELECT 1 FROM ${right} r WHERE ${eq}) AND ${dropNull}`;
      break;
  }
  const out = tmp(s.id, 'o');
  await session.run(`CREATE TEMP TABLE ${out} AS SELECT l.__lid AS __lid, ${select.join(', ')} ${from}`);
  const o = await session.counts(`SELECT count(*) AS n, count(DISTINCT __lid) AS kept, count(*) FILTER (WHERE __lid IS NULL) AS right_only FROM ${out}`);
  // Each left row is either in the output (once or more) or dropped for a counted reason.
  switch (s.type) {
    case 'inner':
    case 'semi':
      for (const [k, v] of Object.entries(unmatched)) rec.drop(k, v);
      break;
    case 'anti':
      rec.drop('matched', matched);
      if (keyNulls === 'drop') rec.drop('null_key', unmatched.null_key);
      break;
    default:
      if (keyNulls === 'drop') rec.drop('null_key', unmatched.null_key);
  }
  rec.ledger.rows_out = o['n'] ?? 0;
  rec.add('right_only', o['right_only'] ?? 0);
  rec.add('fanout', (o['n'] ?? 0) - (o['right_only'] ?? 0) - (o['kept'] ?? 0));
  rec.conserve(ctx.conservation);
  await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT * EXCLUDE (__lid) FROM ${out}`);
  if (s.guards.matchRate) {
    const r = rate(matched, n);
    rec.ratio('match_rate', r);
    const min = s.guards.matchRate.min;
    rec.guard('matchRate', r >= min, s.guards.matchRate, 'match_rate', `matchRate ${fmt(r)} < ${min}`);
  }
}

export async function runAggregate(s: StepOf<'aggregate'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const input = qi(s.input);
  const groups = s.groupBy.map((g) => {
    const f = col(g.field);
    const expr = g.nullAs === undefined ? f : typeof g.nullAs === 'string' ? `COALESCE(CAST(${f} AS VARCHAR), ${lit(g.nullAs)})` : `COALESCE(${f}, ${lit(g.nullAs)})`;
    return { name: g.field, expr };
  });
  const base = Object.entries(s.measures).filter(([, m]) => m.fn !== 'ratio');
  const agg = (m: (typeof base)[number][1]): string => {
    switch (m.fn) {
      case 'count':
        return m.field ? `count(${col(m.field)})` : 'count(*)';
      case 'count_distinct':
        return `count(DISTINCT ${col(m.field)})`;
      case 'ratio':
        throw new Error('unreachable');
      default:
        return `${m.fn}(${col(m.field)})`;
    }
  };
  const g = tmp(s.id, 'g');
  const groupBy = groups.length ? ` GROUP BY ${groups.map((_, i) => i + 1).join(', ')}` : '';
  await session.run(`CREATE TEMP TABLE ${g} AS SELECT ${[...groups.map((x) => `${x.expr} AS ${qi(x.name)}`), ...base.map(([name, m]) => `${agg(m)} AS ${qi(name)}`), 'count(*) AS __n'].join(', ')} FROM ${input} __t${groupBy}`);
  rec.ledger.rows_in = await session.count(s.input);
  const sums = await session.counts(`SELECT count(*) AS groups, coalesce(sum(__n), 0) AS grouped FROM ${g}`);
  rec.count('groups', sums['groups'] ?? 0);
  // Every input row lands in exactly one group.
  rec.conserveBy((sums['grouped'] ?? 0) === rec.ledger.rows_in, ctx.conservation, `${sums['grouped']} rows grouped of ${rec.ledger.rows_in}`);

  // Inputs SUM, AVG and COUNT(field) skip because they are NULL.
  const withField = base.filter(([, m]) => 'field' in m && m.field);
  if (withField.length) {
    const nc = await session.counts(`SELECT ${withField.map(([name, m]) => `count(*) FILTER (WHERE ${col((m as { field: string }).field)} IS NULL) AS ${qi(name)}`).join(', ')} FROM ${input} __t`);
    for (const [name] of withField) rec.count(`null_${name}`.slice(0, 80), nc[name] ?? 0);
    const guard = s.guards.nullMeasures;
    if (guard) {
      const listed = guard.measures ?? withField.map(([n]) => n);
      const worst = Math.max(0, ...listed.map((m) => rate(nc[m] ?? 0, rec.ledger.rows_in)));
      rec.ratio('null_share_max', rec.ledger.rows_in ? worst : 0);
      rec.guard('nullMeasures', guard.maxShare === undefined || !rec.ledger.rows_in || worst <= guard.maxShare, guard, 'null_share', `nullMeasures: ${fmt(worst)} of inputs are NULL`);
    }
  }
  if (s.guards.singleCurrency) {
    const cy = col(s.guards.singleCurrency.currencyField);
    const c = await session.counts(`SELECT coalesce(max(n), 0) AS m FROM (SELECT count(DISTINCT ${cy}) AS n FROM ${input} __t${groups.length ? ` GROUP BY ${groups.map((x) => x.expr).join(', ')}` : ''})`);
    rec.count('max_currencies_per_group', c['m'] ?? 0);
    rec.guard('singleCurrency', (c['m'] ?? 0) <= 1, s.guards.singleCurrency, 'mixed_currencies', `singleCurrency: a group sums ${c['m']} currencies, add the currency to groupBy`);
  }
  if (s.guards.totalsMatch) {
    let mismatched = 0;
    const detail: Record<string, { total: number; sumOfGroups: number }> = {};
    for (const name of s.guards.totalsMatch.measures) {
      const m = s.measures[name];
      if (!m || !['count', 'count_distinct', 'sum'].includes(m.fn)) fail(ctx, 'not_additive', `totalsMatch: ${name} is not a count, count_distinct or sum`, 'totalsMatch');
      const c = await session.counts(`SELECT (SELECT ${agg(m as (typeof base)[number][1])} FROM ${input} __t) AS total, (SELECT coalesce(sum(${qi(name)}), 0) FROM ${g}) AS groups`);
      const total = c['total'] ?? 0;
      const sumOfGroups = c['groups'] ?? 0;
      detail[name] = { total, sumOfGroups };
      if (Math.abs(total - sumOfGroups) > 1e-9 * Math.max(1, Math.abs(total))) mismatched++;
    }
    rec.diagnostics['totalsMatch'] = detail;
    rec.count('totals_mismatched', mismatched);
    rec.guard('totalsMatch', mismatched === 0, s.guards.totalsMatch, 'totals_mismatch', `totalsMatch: ${mismatched} measures differ from the ungrouped total`);
  }

  const ratios = Object.entries(s.measures).filter((e): e is [string, Extract<(typeof e)[1], { fn: 'ratio' }>] => e[1].fn === 'ratio');
  const ratioSql = ratios.map(([name, m]) => `(CASE WHEN ${col(m.den)} IS NULL OR ${col(m.den)} = 0 THEN NULL ELSE CAST(${col(m.num)} AS DOUBLE) / ${col(m.den)} END) AS ${qi(name)}`);
  if (ratios.length) rec.count('div_by_zero', (await session.counts(`SELECT count(*) FILTER (WHERE ${ratios.map(([, m]) => `${col(m.den)} = 0`).join(' OR ')}) AS z FROM ${g} __t`))['z'] ?? 0);
  const outCols = [...groups.map((x) => col(x.name)), ...base.map(([name]) => col(name)), ...ratioSql];
  const shaped = tmp(s.id, 'shaped');
  await session.run(`CREATE TEMP TABLE ${shaped} AS SELECT ${outCols.join(', ')} FROM ${g} __t`);
  if (s.having) {
    const p = tri(compileExpr(s.having, ctx.plan.params));
    const c = await session.counts(`SELECT count(*) FILTER (WHERE ${p} = 0) AS f, count(*) FILTER (WHERE ${p} IS NULL) AS u FROM ${shaped} __t`);
    rec.count('having_dropped_groups', (c['f'] ?? 0) + (c['u'] ?? 0));
    await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT * FROM ${shaped} __t WHERE ${p} = 1`);
  } else {
    await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT * FROM ${shaped}`);
  }
  rec.ledger.rows_out = await session.count(s.id);
}

export async function runDerive(s: StepOf<'derive'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const existing = new Set((await session.columns(s.input)).map((c) => c.name));
  const denominators: string[] = [];
  const casts: Array<{ source: string; result: string }> = [];
  const compiled = Object.entries(s.columns).map(([name, v]) => ({ name, sql: compileValue(v, ctx.plan.params, denominators, casts) }));
  const replace = compiled.filter((c) => existing.has(c.name));
  const added = compiled.filter((c) => !existing.has(c.name));
  const star = replace.length ? `* REPLACE (${replace.map((c) => `${c.sql} AS ${qi(c.name)}`).join(', ')})` : '*';
  const c = await session.counts(
    `SELECT count(*) AS n, count(*) FILTER (WHERE ${denominators.length ? denominators.map((d) => `CAST(${d} AS DOUBLE) = 0`).join(' OR ') : 'FALSE'}) AS z, count(*) FILTER (WHERE ${casts.length ? casts.map((x) => `(${x.source} IS NOT NULL AND ${x.result} IS NULL)`).join(' OR ') : 'FALSE'}) AS f FROM ${qi(s.input)} __t`,
  );
  await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT ${[star, ...added.map((x) => `${x.sql} AS ${qi(x.name)}`)].join(', ')} FROM ${qi(s.input)} __t`);
  rec.ledger.rows_in = c['n'] ?? 0;
  rec.ledger.rows_out = await session.count(s.id);
  rec.conserve(ctx.conservation);
  rec.count('div_by_zero', c['z'] ?? 0);
  if (s.guards.divByZero) rec.guard('divByZero', (c['z'] ?? 0) === 0, s.guards.divByZero, 'div_by_zero', `divByZero: ${c['z']} rows divide by zero`);
  typesGuard(ctx, c['f'] ?? 0, s.guards.types);
}

export async function runUnion(s: StepOf<'union'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const shapes = await Promise.all(s.inputs.map(async (i) => (await session.columns(i)).map((c) => `${c.name}:${c.type}`).sort().join(',')));
  const mismatched = shapes.filter((x) => x !== shapes[0]).length;
  rec.count('schema_mismatches', mismatched);
  rec.guard('schemaMatch', mismatched === 0, s.guards.schemaMatch, 'schema_mismatch', `schemaMatch: ${mismatched} inputs differ in columns or types`);
  let total = 0;
  for (const i of s.inputs) total += await session.count(i);
  rec.ledger.rows_in = total;
  const all = s.inputs.map((i) => `SELECT * FROM ${qi(i)}`).join(' UNION ALL BY NAME ');
  await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT ${s.distinct ? 'DISTINCT ' : ''}* FROM (${all})`);
  rec.ledger.rows_out = await session.count(s.id);
  if (s.distinct) rec.drop('duplicate', total - rec.ledger.rows_out);
  rec.conserve(ctx.conservation);
}

export async function runSql(s: StepOf<'sql'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const shape = sqlShapeProblem(s.sql) ?? (await session.checkSelect(s.sql, s.inputs));
  if (shape) fail(ctx, shape, `sql: refused (${shape})`);
  let total = 0;
  for (const i of s.inputs) total += await session.count(i);
  await session.run(`CREATE TABLE ${qi(s.id)} AS ${s.sql.replace(/;\s*$/, '')}`);
  rec.ledger.rows_in = total;
  rec.ledger.rows_out = await session.count(s.id);
  // Counted, but not provable: the step is opaque and the run is unverified.
  rec.ledger.opaque = true;
  rec.ledger.conservation = 'unverifiable';
  rec.ledger.guards.opaque = 'warn';
}

export async function runReport(s: StepOf<'report'>, ctx: StepContext): Promise<void> {
  const { rec, session } = ctx;
  const have = new Set((await session.columns(s.input)).map((c) => c.name));
  const missing = [...s.columns, ...s.sort.map((x) => x.field)].filter((c) => !have.has(c));
  if (missing.length) fail(ctx, 'unknown_column', `report: ${missing.length} columns are not in the input`);
  const order = [...s.sort.map((x) => `${col(x.field)} ${x.desc ? 'DESC' : 'ASC'} NULLS LAST`), ...s.columns.map((c) => `${col(c)} ASC NULLS LAST`)];
  await session.run(`CREATE TABLE ${qi(s.id)} AS SELECT ${s.columns.map(col).join(', ')} FROM ${qi(s.input)} __t ORDER BY ${order.join(', ')}`);
  rec.ledger.rows_in = await session.count(s.input);
  rec.ledger.rows_out = await session.count(s.id);
  rec.conserve(ctx.conservation);
  if (s.guards.nonEmpty) rec.guard('nonEmpty', rec.ledger.rows_out > 0, s.guards.nonEmpty, 'empty', 'nonEmpty: the report has no rows');
  if (s.guards.expect) {
    const bad = s.guards.expect.rules.map((r) => {
      const c = col(r.field);
      const parts = [r.min !== undefined ? `${c} < ${lit(r.min)}` : null, r.max !== undefined ? `${c} > ${lit(r.max)}` : null, r.notNull ? `${c} IS NULL` : null].filter(Boolean);
      return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
    });
    const v = await session.count(s.id, bad.join(' OR '));
    rec.count('expect_violations', v);
    rec.guard('expect', v === 0, s.guards.expect, 'expect_violations', `expect: ${v} rows break the bounds`);
  }
}

export async function runStep(step: PipelineStep, ctx: StepContext): Promise<void> {
  switch (step.op) {
    case 'fetch':
      return runFetch(step, ctx);
    case 'query':
      return runQuery(step, ctx);
    case 'normalize':
      return runNormalize(step, ctx);
    case 'filter':
      return runFilter(step, ctx);
    case 'join':
      return runJoin(step, ctx);
    case 'aggregate':
      return runAggregate(step, ctx);
    case 'derive':
      return runDerive(step, ctx);
    case 'union':
      return runUnion(step, ctx);
    case 'sql':
      return runSql(step, ctx);
    case 'report':
      return runReport(step, ctx);
  }
}

export { exprFields };
