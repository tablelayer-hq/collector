import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  MANIFEST_SCHEMA,
  SNAPSHOT_SCHEMA,
  SnapshotPart,
  canonicalize,
  sha256Hex,
  signManifest,
  type Manifest,
  type PayloadDataset,
  type SourceKind,
} from '@ctx/protocol';
import { redactField, type EffectivePolicy } from '@ctx/policy';
import type { DatasetRef, RawSource } from '@ctx/connectors';

// Payload builder: redact every field, split by namespace into parts
// of at most 5 MB compressed, hash each part, sign the manifest.

export const MAX_PART_BYTES = 5 * 1024 * 1024;

export interface BuiltPart {
  n: number;
  namespaces: string[][];
  json: string; // canonical JSON, the exact bytes before compression
  body: Uint8Array; // compressed bytes that are sent
  sha256: string;
}

export interface BuiltSnapshot {
  manifest: Manifest;
  parts: BuiltPart[];
  counts: { datasets: number; fields: number; byLevel: Record<string, number>; byClass: Record<string, number>; omitted: number };
}

export interface BuildOptions {
  source: string;
  sourceKind: SourceKind;
  takenAt: string;
  collector: { id: string; version: string };
  policyVersion: number;
  localPolicyHash: string;
  privateKeyPem: string;
  maxPartBytes?: number;
}

const nsKey = (ns: string[]) => ns.join('\u0000');

/** Resolves partial dataset references (saved queries and semantic models often name only schema.table) against the extracted datasets. */
function resolveRef(ref: DatasetRef, raw: RawSource): DatasetRef {
  const hit = raw.datasets.filter((d) => d.name === ref.name && ref.namespace.every((seg, i) => d.namespace[d.namespace.length - ref.namespace.length + i] === seg));
  return hit.length === 1 ? { namespace: hit[0]!.namespace, name: hit[0]!.name } : ref;
}

export function redactSource(source: string, raw: RawSource, policy: EffectivePolicy): { datasets: PayloadDataset[]; counts: BuiltSnapshot['counts'] } {
  const counts: BuiltSnapshot['counts'] = { datasets: 0, fields: 0, byLevel: {}, byClass: {}, omitted: 0 };
  const datasets: PayloadDataset[] = [];
  const sorted = [...raw.datasets].sort((a, b) => nsKey(a.namespace).localeCompare(nsKey(b.namespace)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ds of sorted) {
    const fields = [];
    for (const f of [...ds.fields].sort((a, b) => a.ordinal - b.ordinal)) {
      const decision = policy.decide({ source, namespace: ds.namespace, dataset: ds.name, field: f.name });
      const { field, class: cls } = redactField({ ...f, rowCount: ds.rowCount }, decision);
      counts.byClass[cls] = (counts.byClass[cls] ?? 0) + 1;
      if (!field) {
        counts.omitted++;
        continue;
      }
      counts.byLevel[field.disclosed] = (counts.byLevel[field.disclosed] ?? 0) + 1;
      fields.push(field);
    }
    const kept = new Set(fields.map((f) => f.name));
    counts.datasets++;
    counts.fields += fields.length;
    datasets.push({
      namespace: ds.namespace,
      name: ds.name,
      kind: ds.kind,
      rowCount: ds.rowCount,
      rowCountQuality: ds.rowCountQuality,
      comment: ds.comment,
      freshnessAt: ds.freshnessAt,
      keys: {
        primary: ds.keys.primary.filter((k) => kept.has(k)),
        unique: ds.keys.unique.filter((u) => u.every((k) => kept.has(k))),
        foreign: ds.keys.foreign.filter((fk) => fk.fields.every((k) => kept.has(k))),
      },
      fields,
    });
  }
  return { datasets, counts };
}

export function buildSnapshot(raw: RawSource, policy: EffectivePolicy, opts: BuildOptions): BuiltSnapshot {
  const { datasets, counts } = redactSource(opts.source, raw, policy);
  const maxBytes = opts.maxPartBytes ?? MAX_PART_BYTES;
  const namespaces = [...raw.namespaces].sort((a, b) => nsKey(a.path).localeCompare(nsKey(b.path)));

  // One group per namespace; namespace-less extras (lineage, usage, artifacts) ride on part 0.
  const groups = namespaces.map((ns) => ({ ns, datasets: datasets.filter((d) => nsKey(d.namespace) === nsKey(ns.path)) }));
  if (groups.length === 0) groups.push({ ns: { path: [], comment: null }, datasets: [] });

  // Grants only for datasets that survived the policy.
  const shipped = new Set(datasets.map((d) => `${nsKey(d.namespace)}/${d.name}`));
  const grants = (raw.grants ?? []).map((g) => ({ role: g.role, dataset: resolveRef(g.dataset, raw), privilege: 'select' as const })).filter((g) => shipped.has(`${nsKey(g.dataset.namespace)}/${g.dataset.name}`));
  const parts: BuiltPart[] = [];
  const pushPart = (ns: { path: string[]; comment: string | null }, chunk: PayloadDataset[]) => {
    const n = parts.length;
    const body = SnapshotPart.parse({
      schema: SNAPSHOT_SCHEMA,
      source: opts.source,
      part: n,
      namespaces: [ns],
      datasets: chunk,
      lineage: n === 0 ? raw.lineage.map((l) => ({ ...l, from: resolveRef(l.from, raw), to: resolveRef(l.to, raw) })) : [],
      usage: n === 0 ? raw.usage : [],
      artifacts: n === 0 ? raw.artifacts.map((a) => ({ ...a, refs: a.refs.map((r) => resolveRef(r, raw)), joins: (a.joins ?? []).map((j) => ({ ...j, left: resolveRef(j.left, raw), right: resolveRef(j.right, raw) })) })) : [],
      // Only when there are any, so payloads without grants stay byte-identical.
      ...(n === 0 && grants.length ? { grants } : {}),
    });
    const json = canonicalize(body);
    const compressed = new Uint8Array(zstdCompressSync(Buffer.from(json)));
    parts.push({ n, namespaces: [ns.path], json, body: compressed, sha256: sha256Hex(compressed) });
    return compressed.byteLength;
  };

  for (const g of groups) {
    let chunk: PayloadDataset[] = [];
    for (const ds of g.datasets) {
      chunk.push(ds);
      // Rough pre-check on uncompressed size keeps a single namespace from exceeding the part limit.
      if (canonicalize(chunk).length > maxBytes * 4 && chunk.length > 1) {
        chunk.pop();
        pushPart(g.ns, chunk);
        chunk = [ds];
      }
    }
    pushPart(g.ns, chunk);
  }

  const manifest = signManifest(
    {
      schema: MANIFEST_SCHEMA,
      source: opts.source,
      sourceKind: opts.sourceKind,
      takenAt: opts.takenAt,
      collector: opts.collector,
      policy: { level: policy.level, profile: policy.profile, policyVersion: opts.policyVersion, localPolicyHash: opts.localPolicyHash },
      complete: raw.failedNamespaces.length === 0,
      parts: parts.map((p) => ({ n: p.n, namespaces: p.namespaces, sha256: p.sha256, bytes: p.body.byteLength, encoding: 'zstd' as const })),
    },
    opts.privateKeyPem,
  );
  return { manifest, parts, counts };
}

export function decodePart(body: Uint8Array): SnapshotPart {
  return SnapshotPart.parse(JSON.parse(zstdDecompressSync(body).toString('utf8')));
}
