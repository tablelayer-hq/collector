import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { jcsHash, sha256Hex } from './jcs.ts';
import type { Manifest, ManifestBody } from './schemas.ts';

// Ed25519 signatures. Domain-separation prefixes keep a manifest signature from
// ever verifying as a request or task-result signature.
const DOMAIN = {
  manifest: 'ctx.manifest.v1\n',
  request: 'ctx.request.v1\n',
  task: 'ctx.task-result.v1\n',
} as const;
export type SignatureDomain = keyof typeof DOMAIN;

export interface KeyPair {
  privateKeyPem: string;
  publicKey: string; // base64 raw 32 bytes
}

export function generateKeyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: rawPublicKey(publicKey) };
}

function rawPublicKey(key: KeyObject): string {
  const der = key.export({ type: 'spki', format: 'der' });
  return Buffer.from(der.subarray(der.length - 32)).toString('base64');
}

export function publicKeyFromPrivate(privateKeyPem: string): string {
  return rawPublicKey(createPublicKey(createPrivateKey(privateKeyPem)));
}

function publicKeyObject(publicKeyB64: string): KeyObject {
  const raw = Buffer.from(publicKeyB64, 'base64');
  if (raw.length !== 32) throw new Error('ed25519 public key must be 32 bytes');
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return createPublicKey({ key: Buffer.concat([prefix, raw]), format: 'der', type: 'spki' });
}

export function signDomain(domain: SignatureDomain, message: string, privateKeyPem: string): string {
  const sig = sign(null, Buffer.from(DOMAIN[domain] + message), createPrivateKey(privateKeyPem));
  return `ed25519:${sig.toString('base64')}`;
}

export function verifyDomain(domain: SignatureDomain, message: string, signature: string, publicKeyB64: string): boolean {
  if (!signature.startsWith('ed25519:')) return false;
  try {
    return verify(null, Buffer.from(DOMAIN[domain] + message), publicKeyObject(publicKeyB64), Buffer.from(signature.slice(8), 'base64'));
  } catch {
    return false;
  }
}

export function signManifest(body: ManifestBody, privateKeyPem: string): Manifest {
  const contentHash = jcsHash(body);
  return { ...body, contentHash, signature: signDomain('manifest', contentHash, privateKeyPem) };
}

/** Verifies the content hash and the signature; returns a reason on failure. */
export function verifyManifest(manifest: Manifest, publicKeyB64: string): { ok: true } | { ok: false; reason: string } {
  const { contentHash, signature, ...body } = manifest;
  if (jcsHash(body) !== contentHash) return { ok: false, reason: 'content_hash_mismatch' };
  if (!verifyDomain('manifest', contentHash, signature, publicKeyB64)) return { ok: false, reason: 'signature_invalid' };
  return { ok: true };
}

/** Request signature input: method \n path \n timestamp \n sha256(body). */
export function requestSigningString(method: string, path: string, timestamp: string, body: Uint8Array | string): string {
  return `${method.toUpperCase()}\n${path}\n${timestamp}\n${sha256Hex(body)}`;
}

export function signRequest(method: string, path: string, timestamp: string, body: Uint8Array | string, privateKeyPem: string): string {
  return signDomain('request', requestSigningString(method, path, timestamp, body), privateKeyPem);
}

export function verifyRequest(method: string, path: string, timestamp: string, body: Uint8Array | string, signature: string, publicKeyB64: string): boolean {
  return verifyDomain('request', requestSigningString(method, path, timestamp, body), signature, publicKeyB64);
}

export function signTaskResult<T extends { taskId: string; status: string; result?: unknown; error?: unknown }>(
  envelope: T,
  privateKeyPem: string,
): T & { contentHash: string; signature: string } {
  const contentHash = jcsHash(envelope);
  return { ...envelope, contentHash, signature: signDomain('task', contentHash, privateKeyPem) };
}

export function verifyTaskResult(envelope: { contentHash: string; signature: string } & Record<string, unknown>, publicKeyB64: string): boolean {
  const { contentHash, signature, ...body } = envelope;
  return jcsHash(body) === contentHash && verifyDomain('task', contentHash, signature, publicKeyB64);
}
