import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadCases, runCase } from '../src/conformance.ts';

// Runs every case in fixtures/pipelines and prints what differs from expected.json;
// with --update, writes this runner's output as the expected one (review the diff).

const root = new URL('../../../fixtures/pipelines/', import.meta.url).pathname;
const key = JSON.parse(await readFile(join(root, 'fixture-key.json'), 'utf8')) as { privateKeyPem: string; publicKey: string };
let failed = 0;
for (const c of await loadCases(root)) {
  const got = await runCase(c, key);
  const path = join(c.dir, 'expected.json');
  const text = `${JSON.stringify(got, null, 2)}\n`;
  if (process.argv.includes('--update')) await writeFile(path, text);
  const same = (await readFile(path, 'utf8').catch(() => '')) === text;
  if (!same) failed++;
  console.log(`${same ? 'ok  ' : 'DIFF'} ${c.name}: ${got.ledger.status}${got.ledger.failure ? ` (${got.ledger.failure.step}: ${got.ledger.failure.code})` : ''}`);
}
process.exitCode = failed ? 1 : 0;
