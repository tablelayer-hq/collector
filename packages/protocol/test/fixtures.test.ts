import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { canonicalize, jcsHash, sha256Hex } from '../src/jcs.ts';
import { buildDatasetKey, buildFieldKey, buildNamespaceKey, parseDatasetKey, parseFieldKey } from '../src/keys.ts';
import { Manifest, PROTOCOL_VERSION, SnapshotPart, TaskResultEnvelope } from '../src/schemas.ts';
import { signManifest, signRequest, signTaskResult, verifyManifest, verifyRequest, verifyTaskResult } from '../src/signing.ts';
import { fixturePrivateKeyPem, fixturesRoot, writeFixtures, type KeyCase } from './wire-fixtures.ts';

// Every fixture version stays valid under the current code: what a released
// collector sent must still parse, hash and verify (see wire-fixtures.ts).

if (process.env['FIXTURES_UPDATE'] === '1') writeFixtures();

const versions = readdirSync(fixturesRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

describe('wire-protocol fixtures', () => {
  it('has a directory for the current protocol version', () => {
    expect(versions).toContain(PROTOCOL_VERSION);
  });

  describe.each(versions)('%s', (version) => {
    const read = <T,>(file: string): T => JSON.parse(readFileSync(new URL(`${version}/${file}`, fixturesRoot), 'utf8')) as T;
    const { publicKey } = read<{ publicKey: string }>('key.json');

    it('builds and parses the recorded keys byte for byte', () => {
      for (const k of read<KeyCase[]>('keys.json')) {
        expect(buildNamespaceKey(k.source, k.namespace)).toBe(k.namespaceKey);
        expect(buildDatasetKey(k.source, k.namespace, k.name)).toBe(k.datasetKey);
        expect(buildFieldKey(k.datasetKey, k.field)).toBe(k.fieldKey);
        expect(parseDatasetKey(k.datasetKey)).toEqual({ source: k.source, namespace: k.namespace, name: k.name });
        expect(parseFieldKey(k.fieldKey).field).toBe(k.field);
      }
    });

    it('canonicalizes and hashes as recorded', () => {
      for (const c of read<Array<{ value: unknown; canonical: string; hash: string }>>('jcs.json')) {
        expect(canonicalize(c.value)).toBe(c.canonical);
        expect(jcsHash(c.value)).toBe(c.hash);
      }
    });

    // manifest.json with part-0.json (zstd), manifest-identity.json with part-0-identity.json, ...
    const manifests = readdirSync(new URL(`${version}/`, fixturesRoot)).filter((f) => /^manifest(-[a-z]+)?\.json$/.test(f));

    it.each(manifests)('verifies %s and the part it signs, decoded by its encoding', (file) => {
      const manifest = Manifest.parse(read(file));
      expect(verifyManifest(manifest, publicKey)).toEqual({ ok: true });
      const part = read<{ base64: string; decoded: unknown }>(file.replace('manifest', 'part-0'));
      const bytes = Buffer.from(part.base64, 'base64');
      const { sha256, bytes: size, encoding } = manifest.parts[0]!;
      expect(sha256Hex(bytes)).toBe(sha256);
      expect(bytes.byteLength).toBe(size);
      const json = encoding === 'zstd' ? zstdDecompressSync(bytes) : bytes;
      const decoded = SnapshotPart.parse(JSON.parse(json.toString('utf8')));
      expect(canonicalize(decoded)).toBe(canonicalize(SnapshotPart.parse(part.decoded)));
    });

    it('covers every part encoding', () => {
      expect(manifests.map((f) => Manifest.parse(read(f)).parts[0]!.encoding).sort()).toEqual(['identity', 'zstd']);
    });

    it('verifies the signed request and task result', () => {
      const r = read<{ method: string; path: string; timestamp: string; body: string; signature: string }>('request.json');
      expect(verifyRequest(r.method, r.path, r.timestamp, r.body, r.signature, publicKey)).toBe(true);
      const t = read<Record<string, unknown> & { contentHash: string; signature: string }>('task-result.json');
      expect(TaskResultEnvelope.safeParse(t).success).toBe(true);
      expect(verifyTaskResult(t, publicKey)).toBe(true);
    });

    it('rejects every recorded look-alike', () => {
      for (const c of read<Array<{ name: string; kind: string; reason: string; value: Record<string, unknown> }>>('rejected.json')) {
        if (c.kind === 'manifest') expect(verifyManifest(c.value as Manifest, publicKey), c.name).toEqual({ ok: false, reason: c.reason });
        else if (c.kind === 'request') {
          const r = c.value as { method: string; path: string; timestamp: string; body: string; signature: string };
          expect(verifyRequest(r.method, r.path, r.timestamp, r.body, r.signature, publicKey), c.name).toBe(false);
        } else expect(verifyTaskResult(c.value as { contentHash: string; signature: string }, publicKey), c.name).toBe(false);
      }
    });

    it('lists a problem+json body for every collector error code', () => {
      for (const e of read<Array<{ code: string; status: number; body: { code: string; status: number } }>>('errors.json')) {
        expect(e.body.code).toBe(e.code);
        expect(e.body.status).toBe(e.status);
      }
    });
  });

  it('signs the current fixtures with the same bytes (Ed25519 is deterministic)', () => {
    const dir = new URL(`${PROTOCOL_VERSION}/`, fixturesRoot);
    if (!existsSync(dir)) return;
    const read = <T,>(file: string): T => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as T;
    const key = fixturePrivateKeyPem();
    const { contentHash, signature, ...body } = Manifest.parse(read('manifest.json'));
    expect(signManifest(body, key)).toMatchObject({ contentHash, signature });
    const r = read<{ method: string; path: string; timestamp: string; body: string; signature: string }>('request.json');
    expect(signRequest(r.method, r.path, r.timestamp, r.body, key)).toBe(r.signature);
    const { contentHash: th, signature: ts, ...envelope } = read<{ taskId: string; status: string; contentHash: string; signature: string }>('task-result.json');
    expect(signTaskResult(envelope, key)).toMatchObject({ contentHash: th, signature: ts });
  });
});
