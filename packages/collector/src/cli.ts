#!/usr/bin/env node
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Command } from 'commander';
import { collectorBinary, configFileName, loadBrand, readEnv } from '@ctx/brand';
import { CollectorConfigResponse, Policy, RegisterResponse, Task, canonicalize, type SnapshotPart } from '@ctx/protocol';
import { CompiledPolicy } from '@ctx/policy';
import { ConfigError, loadConfig, type CollectorConfig } from './config.ts';
import { decodePart } from './payload.ts';
import { COLLECTOR_VERSION, effectivePolicy, executeTask, openConnector, postTaskResult, snapshotSources, uploadSnapshot, type SourceRound } from './runner.ts';
import { signIn } from './signin.ts';
import { StateDir, fingerprint } from './state.ts';
import { EgressLog, FileTransport, HttpTransport, PolicyViolationError, ResultEgressError, ServerError } from './transport.ts';
import { loadPipelineDocument, runCollectorPipeline } from './pipelines.ts';
import { PipelineKeyStore, fetchPipelineKeys } from './pipeline-keys.ts';
import { DestinationError, PipelineInvalidError, PipelineRefusedError, explain, plan, type RunReport } from '@ctx/pipeline';

// Exit codes are part of the public contract. `pipeline` is a run whose guards failed.
export const EXIT = { ok: 0, config: 2, auth: 3, source: 4, policy: 5, server: 6, pipeline: 7 } as const;

const brand = loadBrand();

/** Best effort: the URL is printed anyway, for a server without a browser. */
function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  } catch {
    // no browser here
  }
}

function stateDir(opts: { stateDir?: string }): StateDir {
  return new StateDir(opts.stateDir ?? readEnv('STATE_DIR') ?? `./.${collectorBinary(brand)}`);
}

async function context(opts: { config: string; stateDir?: string }) {
  const config = await loadConfig(opts.config);
  const state = stateDir(opts);
  const reg = await state.registration();
  const key = await state.signingKey(true);
  const serverPolicy = reg?.serverPolicy ? Policy.parse(reg.serverPolicy) : Policy.parse({});
  return { config, state, reg, key, serverPolicy, policyVersion: reg?.policyVersion ?? 0 };
}

function httpTransport(config: CollectorConfig, state: StateDir, reg: { serverUrl: string; token: string } | null, key: { privateKeyPem: string }, policy: ReturnType<typeof effectivePolicy>) {
  const url = reg?.serverUrl ?? config.server?.url;
  const token = reg?.token ?? config.server?.token ?? readEnv('COLLECTOR_TOKEN');
  if (!url || !token) throw new ConfigError('server url and token are required (run init first)');
  return new HttpTransport({ baseUrl: url, token, privateKeyPem: key.privateKeyPem, egress: new EgressLog(state.dir), guard: { policy } });
}

/**
 * Pinned keys plus the workspace's list, cached in the state directory; fetched from the
 * control plane when the collector is registered and `pipelines.fetchKeys` is on.
 */
async function pipelineKeys(config: CollectorConfig, state: StateDir, fetch = true): Promise<PipelineKeyStore> {
  const reg = fetch && config.pipelines.fetchKeys ? await state.registration() : null;
  const transport = reg ? httpTransport(config, state, reg, await state.signingKey(true), effectivePolicy({ config, serverPolicy: reg.serverPolicy ? Policy.parse(reg.serverPolicy) : Policy.parse({}) })) : null;
  return new PipelineKeyStore({ stateDir: state.dir, pinned: config.pipelines.trustedKeys, fetch: transport ? fetchPipelineKeys(transport) : undefined });
}

async function refreshServerPolicy(transport: HttpTransport, state: StateDir): Promise<{ policy: Policy; version: number }> {
  const res = await transport.send('config', 'GET', '/v1/collector/config', null);
  const cfg = CollectorConfigResponse.parse(res.json);
  const reg = await state.registration();
  if (reg) await state.saveRegistration({ ...reg, serverPolicy: cfg.serverPolicy, policyVersion: cfg.policyVersion });
  return { policy: cfg.serverPolicy, version: cfg.policyVersion };
}

export function summarise(parts: SnapshotPart[]): string {
  const byLevel: Record<string, number> = {};
  const byClass: Record<string, number> = {};
  let withStats = 0;
  let withTop = 0;
  let withSamples = 0;
  let fields = 0;
  for (const p of parts) {
    for (const d of p.datasets) {
      for (const f of d.fields) {
        fields++;
        byLevel[f.disclosed] = (byLevel[f.disclosed] ?? 0) + 1;
        if (f.class !== 'none') byClass[f.class] = (byClass[f.class] ?? 0) + 1;
        if (f.stats) withStats++;
        if (f.topValues) withTop++;
        if (f.samples) withSamples++;
      }
    }
  }
  const classes = Object.entries(byClass).sort().map(([c, n]) => `${n} ${c}`).join(', ') || 'none';
  return `${fields} fields at L0, ${withStats} with stats (L1), ${withTop} with top values (L2), ${withSamples} samples (L3); classes: ${classes}`;
}

export function program(): Command {
  const cli = new Command(collectorBinary(brand)).description(`${brand.productName} metadata collector`).version(COLLECTOR_VERSION);
  const withConfig = (c: Command) => c.option('-c, --config <path>', 'config file', configFileName(brand)).option('--state-dir <dir>', 'state directory');

  withConfig(cli.command('init'))
    .requiredOption('--token <token>', 'one-time registration token from the web app')
    .option('--url <url>', 'control plane URL')
    .option('--name <name>', 'collector name', 'collector')
    .action(async (opts: { token: string; url?: string; name: string; stateDir?: string; config: string }) => {
      const state = stateDir(opts);
      await state.ensure();
      const key = await state.signingKey(true);
      const url = opts.url ?? readEnv('API_URL');
      if (!url) throw new ConfigError('--url is required');
      const transport = new HttpTransport({ baseUrl: url, token: opts.token, privateKeyPem: key.privateKeyPem, egress: new EgressLog(state.dir), guard: { policy: effectivePolicy({ config: { policy: Policy.parse({}) } as CollectorConfig, serverPolicy: Policy.parse({}) }) } });
      const body = Buffer.from(JSON.stringify({ token: opts.token, publicKey: key.publicKey, name: opts.name, version: COLLECTOR_VERSION }));
      const res = RegisterResponse.parse((await transport.send('register', 'POST', '/v1/collector/register', body)).json);
      await state.saveRegistration({ collectorId: res.collectorId, workspaceId: res.workspaceId, serverUrl: url, token: opts.token, keyFingerprint: fingerprint(key.publicKey), policyVersion: res.policyVersion, serverPolicy: res.serverPolicy });
      try {
        await stat(opts.config);
      } catch {
        await writeFile(opts.config, starterConfig(url));
      }
      console.log(`registered collector ${res.collectorId}; key ${fingerprint(key.publicKey)}`);
    });

  withConfig(cli.command('auth'))
    .description("sign in to an API source with your own OAuth app; the tokens stay in the state directory")
    .argument('<source>', 'source id from the config')
    .option('--no-open', 'print the sign-in URL without opening a browser')
    .action(async (sourceId: string, opts: { config: string; stateDir?: string; open: boolean }) => {
      const config = await loadConfig(opts.config);
      const source = config.sources.find((s) => s.id === sourceId);
      if (!source) throw new ConfigError(`no source ${sourceId} in the config`);
      if (source.kind !== 'api') throw new ConfigError(`${sourceId} is a ${source.kind} source; auth signs in to API sources`);
      const state = stateDir(opts);
      await state.ensure();
      await signIn(source, state.credentials(), { log: (line) => console.log(line), ...(opts.open ? { open: openBrowser } : {}) });
      const report = await (await openConnector(source, state.credentials(), new EgressLog(state.dir))).test();
      console.log(report.connected ? `${sourceId}: signed in; tokens saved in ${state.credentials().dir}` : `${sourceId}: signed in, but the test call failed (${report.errorClass})`);
      if (!report.connected) process.exitCode = EXIT.auth;
    });

  withConfig(cli.command('test'))
    .option('--source <id>')
    .action(async (opts: { config: string; stateDir?: string; source?: string }) => {
      const config = await loadConfig(opts.config);
      const state = stateDir(opts);
      await state.ensure();
      const credentials = state.credentials();
      let failed = false;
      for (const source of config.sources.filter((s) => !opts.source || s.id === opts.source)) {
        const connector = await openConnector(source, credentials, new EgressLog(state.dir));
        try {
          const report = await connector.test();
          failed ||= !report.connected;
          console.log(`${source.id} (${source.kind}): ${report.connected ? 'connected' : `failed (${report.errorClass})`}`);
          for (const [f, ok] of Object.entries(report.features)) console.log(`  ${ok ? '✓' : '✗'} ${f}`);
          for (const g of report.missingGrants) console.log(`  missing: ${g}`);
          for (const w of report.warnings ?? []) console.log(`  warning: ${w}`);
          if (report.missingGrants.length) console.log(`  grants script:\n${connector.grantsScript('catalog').replace(/^/gm, '    ')}`);
        } finally {
          await connector.close();
        }
      }
      if (failed) process.exitCode = EXIT.source;
    });

  withConfig(cli.command('snapshot'))
    .option('--source <id>')
    .option('--dry-run', 'write the exact payload to --out and send nothing')
    .option('--out <dir>', 'output directory for --dry-run', './payload')
    .action(async (opts: { config: string; stateDir?: string; source?: string; dryRun?: boolean; out: string }) => {
      const { config, state, reg, key } = await context(opts);
      let { serverPolicy, policyVersion } = await context(opts);
      let transport: HttpTransport | null = null;
      if (!opts.dryRun) {
        transport = httpTransport(config, state, reg, key, effectivePolicy({ config, serverPolicy }));
        ({ policy: serverPolicy, version: policyVersion } = await refreshServerPolicy(transport, state));
        transport.setGuard({ policy: effectivePolicy({ config, serverPolicy }) });
      }
      const sources = config.sources.filter((s) => !opts.source || s.id === opts.source);
      const ctx = { config, serverPolicy, policyVersion, collectorId: reg?.collectorId ?? 'unregistered', privateKeyPem: key.privateKeyPem, credentials: state.credentials(), egress: new EgressLog(state.dir) };
      const rounds = await snapshotSources(sources, ctx, async (source, snap) => {
        if (opts.dryRun) {
          const out = join(opts.out, source.id);
          const ft = new FileTransport(out, new EgressLog(state.dir), { policy: effectivePolicy({ config, serverPolicy }) });
          await ft.send('manifest', 'POST', '/v1/ingest/snapshots', Buffer.from(JSON.stringify(snap.manifest, null, 2)), { ref: 'manifest' });
          for (const p of snap.parts) {
            ft.addReadableCopy(`part-${p.n}`, p.json);
            await ft.send('part', 'PUT', `/v1/ingest/snapshots/dry-run/parts/${p.n}`, p.body, { ref: `part-${p.n}` });
          }
          console.log(`${source.id}: dry run written to ${out}; ${summarise(snap.parts.map((p) => decodePart(p.body)))}`);
        } else {
          const res = await uploadSnapshot(snap, transport!);
          console.log(`${source.id}: ${res.status} ${res.ingestId}; ${summarise(snap.parts.map((p) => decodePart(p.body)))}`);
        }
      });
      reportFailed(rounds);
    });

  withConfig(cli.command('run'))
    .option('--once', 'one snapshot round and one task poll, then exit')
    .action(async (opts: { config: string; stateDir?: string; once?: boolean }) => {
      const { config, state, reg, key, serverPolicy } = await context(opts);
      const transport = httpTransport(config, state, reg, key, effectivePolicy({ config, serverPolicy }));
      const started = Date.now();
      const keys = new PipelineKeyStore({ stateDir: state.dir, pinned: config.pipelines.trustedKeys, fetch: config.pipelines.fetchKeys ? fetchPipelineKeys(transport) : undefined });
      let stopping = false;
      process.on('SIGTERM', () => (stopping = true));
      let nextSnapshot = 0;
      let backoff = 0;
      // The last round's outcome per source, for the heartbeat.
      let rounds: SourceRound[] = config.sources.map((s) => ({ id: s.id, status: 'ok' }));
      while (!stopping) {
        try {
          const { policy, version } = await refreshServerPolicy(transport, state);
          transport.setGuard({ policy: effectivePolicy({ config, serverPolicy: policy }) });
          if (Date.now() >= nextSnapshot) {
            const ctx = { config, serverPolicy: policy, policyVersion: version, collectorId: reg!.collectorId, privateKeyPem: key.privateKeyPem, credentials: state.credentials(), egress: new EgressLog(state.dir) };
            rounds = await snapshotSources(config.sources, ctx, async (_, snap) => {
              await uploadSnapshot(snap, transport);
            });
            reportFailed(rounds);
            nextSnapshot = Date.now() + config.schedule.snapshotEveryMinutes * 60_000;
          }
          const res = await transport.send('tasks', 'GET', `/v1/collector/tasks?wait=${opts.once ? 0 : 25}`, null);
          const tasks = ((res.json as { tasks?: unknown[] } | null)?.tasks ?? []).map((t) => Task.parse(t));
          for (const task of tasks) await postTaskResult(task, await executeTask(task, config, state.credentials(), new EgressLog(state.dir), state.dir, keys), transport, key.privateKeyPem);
          const hb = { version: COLLECTOR_VERSION, uptimeSeconds: Math.floor((Date.now() - started) / 1000), sources: rounds.map((r) => ({ id: r.id, status: r.status, ...(r.errorClass ? { errorClass: r.errorClass } : {}) })), counts: { tasks: tasks.length } };
          await transport.send('heartbeat', 'POST', '/v1/collector/heartbeat', Buffer.from(JSON.stringify(hb)));
          backoff = 0;
        } catch (err) {
          // A server restart or network blip must not stop the daemon. Client errors
          // (revoked token, rejected payload) still exit, so they get noticed.
          const transient = !(err instanceof ServerError) || err.status >= 500 || err.status === 429;
          if (opts.once || !transient) throw err;
          backoff = Math.min(60, Math.max(2, backoff * 2));
          console.error(`round failed (${(err as Error).message}); retrying in ${backoff}s`);
          for (let i = 0; i < backoff * 10 && !stopping; i++) await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        if (opts.once) break;
      }
    });

  cli
    .command('inspect <path>')
    .description('pretty-print a payload with per-level counts')
    .action(async (path: string) => {
      const files = (await stat(path)).isDirectory() ? (await readdir(path)).filter((f) => f.endsWith('.json.zst')).sort().map((f) => join(path, f)) : [path];
      const parts = await Promise.all(files.map(async (f) => decodePart(await readFile(f))));
      console.log(summarise(parts));
    });

  cli
    .command('egress')
    .option('--state-dir <dir>')
    .option('--since <iso>')
    .action(async (opts: { stateDir?: string; since?: string }) => {
      const log = new EgressLog(stateDir(opts).dir);
      const text = await readFile(log.path, 'utf8').catch(() => '');
      for (const line of text.split('\n').filter(Boolean)) {
        const e = JSON.parse(line) as { ts: string };
        if (!opts.since || e.ts >= opts.since) console.log(line);
      }
    });

  withConfig(cli.command('policy').command('explain <path>'))
    .description('show which rules match <source>/<ns.path>/<dataset>#<field> and the resulting level')
    .action(async (path: string, opts: { config: string }) => {
      const config = await loadConfig(opts.config);
      const m = /^([^/]+)\/([^/]+)\/([^#]+)(?:#(.+))?$/.exec(path);
      if (!m) throw new ConfigError('expected <source>/<ns.path>/<dataset>#<field>');
      const decision = new CompiledPolicy(config.policy).decide({ source: m[1]!, namespace: m[2]!.split('.'), dataset: m[3]!, ...(m[4] ? { field: m[4] } : {}) });
      console.log(canonicalize(decision));
    });

  const pipeline = cli.command('pipeline').description('metric pipelines: run here, results stay here, only the ledger (counts) may leave');
  const params = (v: string, acc: Record<string, string>) => {
    const i = v.indexOf('=');
    if (i < 1) throw new ConfigError(`--param expects name=value, got ${v}`);
    return { ...acc, [v.slice(0, i)]: v.slice(i + 1) };
  };
  const loadOptional = async (path: string) => (await stat(path).then(() => true, () => false)) ? loadConfig(path) : undefined;

  withConfig(pipeline.command('validate'))
    .argument('<pipeline>', 'pipeline file, or slug in pipelines.dir')
    .action(async (ref: string, opts: { config: string; stateDir?: string }) => {
      const config = await loadOptional(opts.config);
      const doc = await loadPipelineDocument(ref, config);
      const keys = config ? await (await pipelineKeys(config, stateDir(opts), false)).keysFor(doc as { kid?: string }) : [];
      const p = plan(doc, { allowUnsigned: true, trustedKeys: keys });
      console.log(`valid: ${p.pipeline.id}@${p.pipeline.version} ${p.hash}; ${p.order.length} steps; ${p.signed ? 'signed' : 'unsigned'}`);
    });

  withConfig(pipeline.command('explain'))
    .argument('<pipeline>', 'pipeline file, or slug in pipelines.dir')
    .option('--param <name=value>', 'a param value (repeatable)', params, {})
    .action(async (ref: string, opts: { config: string; stateDir?: string; param: Record<string, string> }) => {
      const config = await loadOptional(opts.config);
      const doc = await loadPipelineDocument(ref, config);
      const keys = config ? await (await pipelineKeys(config, stateDir(opts), false)).keysFor(doc as { kid?: string }) : [];
      console.log(explain(plan(doc, { params: opts.param, allowUnsigned: true, trustedKeys: keys })));
    });

  withConfig(pipeline.command('run'))
    .argument('<pipeline>', 'pipeline file, or slug in pipelines.dir')
    .option('--param <name=value>', 'a param value (repeatable)', params, {})
    .option('--allow-unsigned', 'run an unsigned pipeline this once (as pipelines.allowUnsigned does); the run is marked unverified')
    .option('--json', 'print {result, ledger} as JSON')
    .action(async (ref: string, opts: { config: string; stateDir?: string; param: Record<string, string>; allowUnsigned?: boolean; json?: boolean }) => {
      const config = await loadConfig(opts.config);
      const state = stateDir(opts);
      await state.ensure();
      const report = await runCollectorPipeline(await loadPipelineDocument(ref, config), {
        config,
        stateDir: state.dir,
        credentials: state.credentials(),
        egress: new EgressLog(state.dir),
        keys: await pipelineKeys(config, state),
        params: opts.param,
        allowUnsigned: opts.allowUnsigned === true || config.pipelines.allowUnsigned,
      });
      if (opts.json) console.log(JSON.stringify({ result: report.result ? { columns: report.result.columns, rows: report.result.rows } : null, ledger: report.ledger }));
      else console.log(formatRun(report));
      if (report.ledger.status === 'failed') process.exitCode = EXIT.pipeline;
    });

  return cli;
}

/** A run as text: status, one line per step, the guard that failed, then the result table. */
export function formatRun(report: RunReport): string {
  const l = report.ledger;
  const lines = [`${l.pipeline} ${l.status} (${l.run})${l.warnings ? `, ${l.warnings} warning(s)` : ''}`];
  if (l.window) lines.push(`window [${l.window.from}, ${l.window.to})`);
  for (const [id, s] of Object.entries(l.steps)) {
    const dropped = Object.entries(s.dropped).map(([k, n]) => `${n} ${k}`).join(', ');
    const added = Object.entries(s.added).map(([k, n]) => `+${n} ${k}`).join(', ');
    const guards = Object.entries(s.guards).map(([g, st]) => `${g} ${st}`).join(', ');
    lines.push(`  ${id} (${s.op}) ${s.rows_in} -> ${s.rows_out}${dropped ? `; dropped ${dropped}` : ''}${added ? `; ${added}` : ''}${guards ? `; ${guards}` : ''}${s.warning ? `; ${s.warning}` : ''}`);
  }
  if (l.failure) lines.push(`failed at ${l.failure.step ?? '-'}: ${l.failure.message}`);
  for (const [id, d] of Object.entries(report.diagnostics)) lines.push(`  ${id}: ${JSON.stringify(d)}`);
  if (report.result) {
    const r = report.result;
    const cells = [r.columns.map((c) => c.label ?? c.name), ...r.rows.map((row) => row.map((v) => (v === null ? 'NULL' : String(v))))];
    const widths = cells[0]!.map((_, i) => Math.max(...cells.map((row) => row[i]!.length)));
    lines.push('', ...cells.map((row) => row.map((v, i) => v.padEnd(widths[i]!)).join('  ').trimEnd()));
  }
  return lines.join('\n');
}

/** Prints each failed source; the command then exits with the source code, after the others ran. */
function reportFailed(rounds: SourceRound[]): void {
  for (const r of rounds.filter((x) => x.status === 'error')) console.error(`${r.id}: snapshot failed (${r.errorClass ?? 'other'}): ${r.message ?? ''}`);
  if (rounds.some((r) => r.status === 'error')) process.exitCode = EXIT.source;
}

function starterConfig(url: string): string {
  return `# ${brand.productName} collector configuration. Values like \${VAR} come from the environment.
server:
  url: ${url}
policy:
  level: L2            # L0 names only, L1 + stats, L2 + low-cardinality values, L3 + allowlisted samples
  profile: catalog     # catalog reads statistics only; scan needs SELECT
  scanAllowed: false
  modelDisclosure: L1
  rules: []
    # - { match: "warehouse/HR/*", deny: true }
sources:
  - id: warehouse
    kind: postgres
    connection: \${WAREHOUSE_URL}
`;
}

export async function main(argv: string[]): Promise<number> {
  try {
    await program().parseAsync(argv);
    return typeof process.exitCode === 'number' ? process.exitCode : EXIT.ok;
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`config error: ${err.message}`);
      return EXIT.config;
    }
    if (err instanceof PolicyViolationError || err instanceof ResultEgressError) {
      console.error(err.message);
      return EXIT.policy;
    }
    if (err instanceof PipelineInvalidError || err instanceof PipelineRefusedError || err instanceof DestinationError) {
      console.error(err.message);
      return EXIT.config;
    }
    if (err instanceof ServerError) {
      console.error(err.message);
      return err.status === 401 || err.status === 403 ? EXIT.auth : EXIT.server;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return EXIT.source;
  }
}

// Run when executed directly (resolving symlinks and relative paths).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv);
}
