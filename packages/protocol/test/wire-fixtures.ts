import { createHash, createPrivateKey } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { canonicalize, jcsHash, sha256Hex } from '../src/jcs.ts';
import { buildDatasetKey, buildFieldKey, buildNamespaceKey } from '../src/keys.ts';
import { COLLECTOR_ERROR_CODES, MANIFEST_SCHEMA, PROTOCOL_VERSION, SNAPSHOT_SCHEMA, type ManifestBody, type SnapshotPartInput } from '../src/schemas.ts';
import { publicKeyFromPrivate, signManifest, signRequest, signTaskResult } from '../src/signing.ts';

// Wire-protocol fixtures (packages/protocol/fixtures/<protocol version>/): keys, JCS,
// signed manifests with their part (zstd and identity), a signed request and task result, rejected
// look-alikes and the server's error bodies. A released version's directory is never
// rewritten; servers keep verifying every directory, so old collectors keep working.
//
//   FIXTURES_UPDATE=1 pnpm vitest run packages/protocol/test/fixtures.test.ts
//
// writes the directory for the current PROTOCOL_VERSION. The signing key is derived
// from a public seed: it signs fixtures only and is never a collector key.

export const FIXTURE_KEY_SEED = 'ctx protocol fixture key v1';
export const fixturesRoot = new URL('../fixtures/', import.meta.url);

/** Ed25519 key whose 32-byte private seed is sha256(seed text). */
export function fixturePrivateKeyPem(seedText = FIXTURE_KEY_SEED): string {
  const seed = createHash('sha256').update(seedText).digest();
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' }).toString();
}

export interface KeyCase {
  source: string;
  namespace: string[];
  name: string;
  field: string;
  namespaceKey: string;
  datasetKey: string;
  fieldKey: string;
}

const KEY_INPUTS: Array<Omit<KeyCase, 'namespaceKey' | 'datasetKey' | 'fieldKey'>> = [
  { source: 'warehouse', namespace: ['shop', 'core'], name: 'orders', field: 'net_amount' },
  { source: 'pg', namespace: ['shop', 'public'], name: 'sales.2025', field: 'Amount EUR' },
  { source: 'stripe', namespace: [], name: 'Charge', field: 'amount_captured' },
  // A one-segment namespace named `_` must not collide with the empty namespace.
  { source: 'wh', namespace: ['_'], name: 'x', field: 'y' },
  { source: 'wh', namespace: ['_', 'a'], name: '_', field: '_' },
  { source: 'wh', namespace: ['Mixed Case', 'ns#1'], name: 'tab/le%', field: 'col\tname' },
  { source: 'wh', namespace: ['données'], name: 'Bestellungen', field: 'größe' },
];

export const keyCases = (): KeyCase[] =>
  KEY_INPUTS.map((k) => {
    const datasetKey = buildDatasetKey(k.source, k.namespace, k.name);
    return { ...k, namespaceKey: buildNamespaceKey(k.source, k.namespace), datasetKey, fieldKey: buildFieldKey(datasetKey, k.field) };
  });

const JCS_INPUTS: unknown[] = [
  { b: 1, a: [true, null, 'x'], c: { z: 1.5, y: -0 } },
  { '€': 'euro', '\r': 'cr', '1': 'one', a: 'a' },
  [1e21, 1e-7, 0.1, 123456789012345680000, -1.5e-10],
  { s: 'quote " backslash \\ tab \t newline \n control \u0001 emoji 😀' },
];

export const jcsCases = () => JCS_INPUTS.map((value) => ({ value, canonical: canonicalize(value), hash: jcsHash(value) }));

export const PART: SnapshotPartInput = {
  schema: SNAPSHOT_SCHEMA,
  source: 'warehouse',
  part: 0,
  namespaces: [{ path: ['shop', 'core'], comment: 'Orders and customers.' }],
  datasets: [
    {
      namespace: ['shop', 'core'],
      name: 'orders',
      kind: 'table',
      rowCount: 1200,
      rowCountQuality: 'exact',
      comment: 'One row per order.',
      freshnessAt: '2026-12-01T00:00:00.000Z',
      keys: { primary: ['order_id'], unique: [], foreign: [{ fields: ['customer_id'], refNamespace: ['shop', 'core'], ref: 'customers', refFields: ['customer_id'] }] },
      fields: [
        { name: 'order_id', ordinal: 1, nativeType: 'bigint', logicalType: 'integer', nullable: false, comment: null, stats: { nullFraction: 0, distinctCount: 1200, avgLength: null, quality: 'exact' }, range: null, topValues: null, samples: null, class: 'none', disclosed: 'L1' },
        { name: 'customer_id', ordinal: 2, nativeType: 'bigint', logicalType: 'integer', nullable: false, comment: null, stats: { nullFraction: 0, distinctCount: 300, avgLength: null, quality: 'exact' }, range: { min: 1, max: 300 }, topValues: null, samples: null, class: 'none', disclosed: 'L2' },
        { name: 'status', ordinal: 3, nativeType: 'text', logicalType: 'string', nullable: false, comment: 'Checkout state.', stats: { nullFraction: 0, distinctCount: 3, avgLength: 8, quality: 'exact' }, range: null, topValues: [{ v: 'completed', n: 1000 }, { v: 'refunded', n: 150 }, { v: 'pending', n: 50 }], samples: null, class: 'none', disclosed: 'L2' },
        { name: 'net_amount', ordinal: 4, nativeType: 'numeric(12,2)', logicalType: 'number', nullable: false, comment: null, stats: { nullFraction: 0, distinctCount: 900, avgLength: null, quality: 'sampled' }, range: { min: 0.5, max: 980.25 }, topValues: null, samples: null, class: 'none', disclosed: 'L2' },
        { name: 'ordered_at', ordinal: 5, nativeType: 'timestamptz', logicalType: 'timestamp', nullable: false, comment: null, stats: { nullFraction: 0, distinctCount: 1200, avgLength: null, quality: 'exact' }, range: { min: '2025-01-01T00:00:00Z', max: '2026-11-30T23:59:00Z' }, topValues: null, samples: null, class: 'none', disclosed: 'L1' },
      ],
    },
    {
      namespace: ['shop', 'core'],
      name: 'customers',
      kind: 'table',
      rowCount: 300,
      rowCountQuality: 'estimated',
      comment: null,
      freshnessAt: null,
      keys: { primary: ['customer_id'], unique: [['email']], foreign: [] },
      fields: [
        { name: 'customer_id', ordinal: 1, nativeType: 'bigint', logicalType: 'integer', nullable: false, comment: null, stats: { nullFraction: 0, distinctCount: 300, avgLength: null, quality: 'exact' }, range: null, topValues: null, samples: null, class: 'none', disclosed: 'L1' },
        { name: 'email', ordinal: 2, nativeType: 'text', logicalType: 'string', nullable: false, comment: null, stats: { nullFraction: 0, distinctCount: 300, avgLength: 18, quality: 'exact' }, range: null, topValues: null, samples: null, class: 'pii.direct', disclosed: 'L1' },
        { name: 'segment', ordinal: 3, nativeType: 'text', logicalType: 'string', nullable: true, comment: null, stats: null, range: null, topValues: null, samples: null, class: 'none', disclosed: 'L0' },
      ],
    },
  ],
  lineage: [{ from: { namespace: ['shop', 'staging'], name: 'stg_orders' }, to: { namespace: ['shop', 'core'], name: 'orders' }, via: 'dbt', fields: [{ from: 'amount', to: 'net_amount', transform: 'amount - tax' }] }],
  usage: [{ dataset: { namespace: ['shop', 'core'], name: 'orders' }, queries30d: 42, fieldsUsed: { net_amount: 30, status: 25 }, joins: [{ with: { namespace: ['shop', 'core'], name: 'customers' }, on: [['customer_id', 'customer_id']], count: 12 }], aggregates: [{ fn: 'sum', field: 'net_amount', filterFields: ['status'], count: 20 }] }],
  artifacts: [{ tool: 'dbt', path: 'models/orders.sql', name: 'orders', sql: 'select * from {{ ref("stg_orders") }}', refs: [{ namespace: ['shop', 'staging'], name: 'stg_orders' }], description: 'Orders model.', joins: [] }],
  grants: [{ role: 'analyst', dataset: { namespace: ['shop', 'core'], name: 'orders' }, privilege: 'select' }],
};

export const TAKEN_AT = '2026-12-05T03:00:00.000Z';

export function buildFixtures() {
  const key = fixturePrivateKeyPem();
  const publicKey = publicKeyFromPrivate(key);
  const partJson = canonicalize(PART);
  const partBody = new Uint8Array(zstdCompressSync(Buffer.from(partJson)));
  const body: ManifestBody = {
    schema: MANIFEST_SCHEMA,
    source: 'warehouse',
    sourceKind: 'postgres',
    takenAt: TAKEN_AT,
    collector: { id: 'col_fixture', version: PROTOCOL_VERSION },
    policy: { level: 'L2', profile: 'catalog', policyVersion: 1, localPolicyHash: jcsHash({ level: 'L2' }) },
    complete: true,
    parts: [{ n: 0, namespaces: [['shop', 'core']], sha256: sha256Hex(partBody), bytes: partBody.byteLength, encoding: 'zstd' }],
  };
  const manifest = signManifest(body, key);
  // The same part sent unencoded: servers must honour the encoding the manifest signs.
  const identityBody = new TextEncoder().encode(partJson);
  const identityManifest = signManifest({ ...body, parts: [{ ...body.parts[0]!, sha256: sha256Hex(identityBody), bytes: identityBody.byteLength, encoding: 'identity' }] }, key);
  const requestBody = JSON.stringify(manifest);
  const timestamp = '2026-12-05T03:00:01.000Z';
  const request = { method: 'POST', path: '/v1/ingest/snapshots', timestamp, body: requestBody, signature: signRequest('POST', '/v1/ingest/snapshots', timestamp, requestBody, key) };
  const taskResult = signTaskResult(
    { taskId: 'tsk_fixture', status: 'ok', result: { containment: 0.98, sampleSize: 1000, matched: 980, targetUniqueness: 1, quality: 'sampled', measuredAt: '2026-12-05T03:01:00.000Z' } },
    key,
  );
  const rejected = [
    { name: 'manifest with an edited part hash', kind: 'manifest', reason: 'content_hash_mismatch', value: { ...manifest, parts: [{ ...manifest.parts[0]!, sha256: 'b'.repeat(64) }] } },
    { name: 'manifest signed by another key', kind: 'manifest', reason: 'signature_invalid', value: signManifest(body, fixturePrivateKeyPem(`${FIXTURE_KEY_SEED} (other)`)) },
    { name: 'manifest signature presented as a request signature', kind: 'request', reason: 'signature_invalid', value: { ...request, signature: manifest.signature } },
    { name: 'request replayed on another path', kind: 'request', reason: 'signature_invalid', value: { ...request, path: '/v1/collector/heartbeat' } },
    { name: 'request with an edited body', kind: 'request', reason: 'signature_invalid', value: { ...request, body: requestBody.replace('"complete":true', '"complete":false') } },
    { name: 'task result with an edited result', kind: 'task', reason: 'signature_invalid', value: { ...taskResult, result: { ...(taskResult.result as object), containment: 0.1 } } },
  ];
  const errors = COLLECTOR_ERROR_CODES.map((code) => ({ code, status: ERROR_STATUS[code], body: { type: `https://docs.example.test/errors/${code}`, title: code.replace(/_/g, ' '), status: ERROR_STATUS[code], detail: `fixture ${code.replace(/_/g, ' ')}`, code, requestId: 'req_fixture' } }));
  return {
    'key.json': { publicKey, seed: FIXTURE_KEY_SEED, note: 'Fixture signing key derived from the seed; never a collector key.' },
    'keys.json': keyCases(),
    'jcs.json': jcsCases(),
    'manifest.json': manifest,
    'part-0.json': { encoding: 'zstd', base64: Buffer.from(partBody).toString('base64'), decoded: PART },
    'manifest-identity.json': identityManifest,
    'part-0-identity.json': { encoding: 'identity', base64: Buffer.from(identityBody).toString('base64'), decoded: PART },
    'request.json': request,
    'task-result.json': taskResult,
    'rejected.json': rejected,
    'errors.json': errors,
  };
}

/** Status codes the control plane answers with for the collector's error codes. */
export const ERROR_STATUS: Record<(typeof COLLECTOR_ERROR_CODES)[number], number> = {
  unauthorized: 401,
  signature_invalid: 401,
  policy_violation: 422,
  payload_too_large: 413,
  duplicate_ingest: 409,
  validation_failed: 400,
  collector_outdated: 426,
};

export function writeFixtures(version = PROTOCOL_VERSION): void {
  const dir = new URL(`${version}/`, fixturesRoot);
  mkdirSync(dir, { recursive: true });
  for (const [file, value] of Object.entries(buildFixtures())) writeFileSync(new URL(file, dir), `${JSON.stringify(value, null, 2)}\n`);
}
