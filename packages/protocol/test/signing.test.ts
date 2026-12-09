import { describe, expect, it } from 'vitest';
import { canonicalize, jcsHash } from '../src/jcs.ts';
import { MANIFEST_SCHEMA, type ManifestBody } from '../src/schemas.ts';
import { generateKeyPair, signManifest, signRequest, verifyManifest, verifyRequest, signDomain, verifyDomain } from '../src/signing.ts';

const body: ManifestBody = {
  schema: MANIFEST_SCHEMA,
  source: 'warehouse',
  sourceKind: 'postgres',
  takenAt: '2026-12-05T03:00:00.000Z',
  collector: { id: 'col_1', version: '0.1.0' },
  policy: { level: 'L2', profile: 'catalog', policyVersion: 1, localPolicyHash: 'sha256:00' },
  complete: true,
  parts: [{ n: 0, namespaces: [['shop', 'public']], sha256: 'a'.repeat(64), bytes: 10, encoding: 'zstd' }],
};

describe('jcs', () => {
  it('sorts keys and is stable', () => {
    expect(canonicalize({ b: 1, a: [true, null, 'x'], c: { z: 1.5, y: -0 } })).toBe('{"a":[true,null,"x"],"b":1,"c":{"y":0,"z":1.5}}');
    expect(jcsHash({ a: 1, b: 2 })).toBe(jcsHash({ b: 2, a: 1 }));
  });
});

describe('signing', () => {
  const keys = generateKeyPair();

  it('signs and verifies a manifest covering every part hash', () => {
    const m = signManifest(body, keys.privateKeyPem);
    expect(verifyManifest(m, keys.publicKey)).toEqual({ ok: true });
    const tampered = { ...m, parts: [{ ...m.parts[0]!, sha256: 'b'.repeat(64) }] };
    expect(verifyManifest(tampered, keys.publicKey)).toEqual({ ok: false, reason: 'content_hash_mismatch' });
    expect(verifyManifest(m, generateKeyPair().publicKey)).toEqual({ ok: false, reason: 'signature_invalid' });
  });

  it('separates signature domains', () => {
    const sig = signDomain('manifest', 'x', keys.privateKeyPem);
    expect(verifyDomain('manifest', 'x', sig, keys.publicKey)).toBe(true);
    expect(verifyDomain('task', 'x', sig, keys.publicKey)).toBe(false);
  });

  it('signs requests over method, path, timestamp and body hash', () => {
    const sig = signRequest('post', '/v1/ingest/snapshots', '2026-12-05T00:00:00Z', '{}', keys.privateKeyPem);
    expect(verifyRequest('POST', '/v1/ingest/snapshots', '2026-12-05T00:00:00Z', '{}', sig, keys.publicKey)).toBe(true);
    expect(verifyRequest('POST', '/v1/ingest/snapshots', '2026-12-05T00:00:00Z', '{"a":1}', sig, keys.publicKey)).toBe(false);
  });
});
