import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// brand:guard: no forbidden brand string in any tracked file outside brand/ and docs/,
// including file names. Case-insensitive. The words are kept as fingerprints in
// brand/brand.json (`forbiddenSha256`: length and SHA-256 of the lower-case word), so
// this public repository never spells out the names it keeps out; BRAND_FORBIDDEN
// (comma-separated, from CI) adds plain words. Fingerprint a word with
// `node scripts/brand-guard.ts --fingerprint <word>`.

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
if (process.argv[2] === '--fingerprint') {
  const word = (process.argv[3] ?? '').toLowerCase();
  console.log(JSON.stringify({ length: word.length, sha256: sha(word) }));
  process.exit(0);
}

const manifest = JSON.parse(readFileSync(new URL('../brand/brand.json', import.meta.url), 'utf8')) as { forbidden?: string[]; forbiddenSha256?: Array<{ length: number; sha256: string }> };
const extra = (process.env['BRAND_FORBIDDEN'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const plain = [...(manifest.forbidden ?? []), ...extra].map((s) => s.toLowerCase());
const hashed = new Map<number, Set<string>>();
for (const f of manifest.forbiddenSha256 ?? []) hashed.set(f.length, (hashed.get(f.length) ?? new Set()).add(f.sha256));

/** True when the lower-case text contains a forbidden word, plain or fingerprinted. */
function hit(text: string): boolean {
  if (plain.some((w) => text.includes(w))) return true;
  for (const [len, set] of hashed) {
    // Only windows made of letters, digits and dashes can match a word; skip the rest cheaply.
    for (let i = 0; i + len <= text.length; i++) {
      const c = text.charCodeAt(i);
      if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) continue;
      if (set.has(sha(text.slice(i, i + len)))) return true;
    }
  }
  return false;
}

const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter((f) => f && !f.startsWith('brand/') && !f.startsWith('docs/'));

const hits: string[] = [];
for (const file of files) {
  if (hit(file.toLowerCase())) hits.push(`${file}: file name contains a forbidden brand string`);
  let text: string;
  try {
    text = readFileSync(file, 'utf8').toLowerCase();
  } catch {
    continue;
  }
  if (!hit(text)) continue;
  text.split('\n').forEach((line, i) => {
    if (hit(line)) hits.push(`${file}:${i + 1}: forbidden brand string`);
  });
}
if (hits.length > 0) {
  console.error(hits.join('\n'));
  console.error(`brand:guard failed: ${hits.length} hit(s). Use the brand manifest instead of literals.`);
  process.exit(1);
}
console.log(`brand:guard ok (${files.length} files)`);
