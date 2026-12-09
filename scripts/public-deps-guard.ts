import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';

// public-deps guard: this repository is public, so it may depend only on itself, on
// published packages and on the public repositories named in scripts/public-deps.json
// (linked under .repos/ until they are published). It fails on:
// - an internal-scope dependency that is neither a workspace package here nor a
//   package of an allowed public repository;
// - a link:/file:/portal: path that leaves the repository except into an allowed
//   .repos/<public repo>/;
// - an import of an internal-scope package no package.json here declares;
// - any reference to a .repos/ folder that is not an allowed public repository.

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const config = JSON.parse(readFileSync(join(root, 'scripts/public-deps.json'), 'utf8')) as { scope: string; publicRepos: string[] };
const scope = `${config.scope}/`;
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
const manifests = files.filter((f) => f === 'package.json' || f.endsWith('/package.json')).filter((f) => !f.includes('node_modules/'));

type Manifest = { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
const read = (f: string) => JSON.parse(readFileSync(join(root, f), 'utf8')) as Manifest;
const workspace = new Set(manifests.map((f) => read(f).name).filter((n): n is string => Boolean(n)));

/** Package names inside an allowed public repository, when it is checked out. */
function publicPackages(repo: string): Set<string> {
  const dir = join(root, '.repos', repo);
  if (!existsSync(dir)) return new Set();
  const list = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' }).split('\n').filter((f) => f.endsWith('package.json') && !f.includes('node_modules/'));
  return new Set(list.map((f) => (JSON.parse(readFileSync(join(dir, f), 'utf8')) as Manifest).name).filter((n): n is string => Boolean(n)));
}
const allowedExternal = new Map(config.publicRepos.map((r) => [r, publicPackages(r)]));

const problems: string[] = [];
const declared = new Set<string>();
for (const file of manifests) {
  const m = read(file);
  const dir = posix.dirname(file);
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    for (const [dep, spec] of Object.entries(m[field] ?? {})) {
      declared.add(dep);
      const local = /^(link|file|portal):(.*)$/.exec(spec);
      if (local) {
        const target = posix.normalize(posix.join(dir, local[2]!));
        const repo = /^\.repos\/([^/]+)\//.exec(target)?.[1];
        if (target.startsWith('..')) problems.push(`${file}: ${dep} points outside the repository (${spec})`);
        else if (target.startsWith('.repos/') && !(repo && allowedExternal.has(repo))) problems.push(`${file}: ${dep} links .repos/${repo ?? '?'}, which is not an allowed public repository`);
        else if (repo && allowedExternal.get(repo)!.size && !allowedExternal.get(repo)!.has(dep)) problems.push(`${file}: ${dep} is not a package of the public repository ${repo}`);
        continue;
      }
      if (!dep.startsWith(scope)) continue;
      if (spec.startsWith('workspace:')) {
        if (!workspace.has(dep)) problems.push(`${file}: ${dep} is not a workspace package of this repository`);
      } else {
        problems.push(`${file}: ${dep}@${spec} — internal-scope packages must come from this workspace or an allowed public repository`);
      }
    }
  }
}

const sources = files.filter((f) => /\.(ts|tsx|mts|js|mjs)$/.test(f) && !f.startsWith('.repos/') && !f.includes('node_modules/'));
const otherRepos = /\.repos\/([A-Za-z0-9_.-]+)/g;
for (const file of [...sources, ...files.filter((f) => /\.(json|ya?ml|md|sh|Dockerfile)$|Dockerfile$/.test(f))]) {
  let text: string;
  try {
    text = readFileSync(join(root, file), 'utf8');
  } catch {
    continue;
  }
  for (const m of text.matchAll(otherRepos)) if (!config.publicRepos.includes(m[1]!)) problems.push(`${file}: refers to .repos/${m[1]}, which is not an allowed public repository`);
  if (!sources.includes(file)) continue;
  for (const m of text.matchAll(/(?:from\s+|import\(\s*)['"]([^'"]+)['"]/g)) {
    const spec = m[1]!;
    if (spec.startsWith(scope)) {
      const name = spec.split('/').slice(0, 2).join('/');
      if (!workspace.has(name) && !declared.has(name)) problems.push(`${file}: imports ${name}, which no package.json here declares`);
    } else if (spec.startsWith('.')) {
      const target = relative(root, resolve(root, dirname(file), spec));
      if (target.startsWith('..')) problems.push(`${file}: imports ${spec}, outside the repository`);
    }
  }
}

if (problems.length) {
  console.error([...new Set(problems)].join('\n'));
  console.error(`public-deps guard failed: ${new Set(problems).size} problem(s).`);
  process.exit(1);
}
console.log(`public-deps guard ok (${manifests.length} manifests, ${sources.length} sources; public repos: ${config.publicRepos.join(', ') || 'none'})`);
