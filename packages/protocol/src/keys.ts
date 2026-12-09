// Natural keys. Identifiers stay case-exact; reserved characters
// inside an identifier are percent-encoded so keys parse back unambiguously.

const SOURCE_SLUG = /^[a-z0-9][a-z0-9_-]{0,62}$/;
// Reserved: / # . % whitespace and control characters.
const RESERVED = /[/#.%\s\u0000-\u001f\u007f]/gu;

export function encodeSegment(identifier: string): string {
  if (identifier.length === 0) throw new Error('empty identifier');
  return identifier.replace(RESERVED, (c) => {
    const bytes = new TextEncoder().encode(c);
    return Array.from(bytes, (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
  });
}

export function decodeSegment(segment: string): string {
  return decodeURIComponent(segment);
}

export function assertSourceSlug(slug: string): void {
  if (!SOURCE_SLUG.test(slug)) throw new Error(`invalid source slug: ${JSON.stringify(slug)}`);
}

export function encodeNsPath(namespace: readonly string[]): string {
  if (namespace.length === 0) return '_';
  // `_` alone marks the empty namespace, so a one-segment namespace named `_` is
  // percent-encoded; `_` anywhere else is unambiguous and keeps its bytes.
  if (namespace.length === 1 && namespace[0] === '_') return '%5F';
  return namespace.map(encodeSegment).join('.');
}

export function buildSourceKey(source: string): string {
  assertSourceSlug(source);
  return `src:${source}`;
}

export function buildNamespaceKey(source: string, namespace: readonly string[]): string {
  assertSourceSlug(source);
  return `ns:${source}/${encodeNsPath(namespace)}`;
}

export function buildDatasetKey(source: string, namespace: readonly string[], name: string): string {
  assertSourceSlug(source);
  return `ds:${source}/${encodeNsPath(namespace)}/${encodeSegment(name)}`;
}

export function buildFieldKey(datasetKey: string, field: string): string {
  parseDatasetKey(datasetKey);
  return `fld:${datasetKey}#${encodeSegment(field)}`;
}

export interface ParsedDatasetKey {
  source: string;
  namespace: string[];
  name: string;
}

export function parseDatasetKey(key: string): ParsedDatasetKey {
  const m = /^ds:([^/]+)\/([^/#]+)\/([^/#.]+)$/.exec(key);
  if (!m) throw new Error(`invalid dataset key: ${key}`);
  const [, source, ns, name] = m as unknown as [string, string, string, string];
  assertSourceSlug(source);
  return {
    source,
    namespace: ns === '_' ? [] : ns.split('.').map(decodeSegment),
    name: decodeSegment(name),
  };
}

export interface ParsedFieldKey extends ParsedDatasetKey {
  datasetKey: string;
  field: string;
}

export function parseFieldKey(key: string): ParsedFieldKey {
  const m = /^fld:(ds:[^#]+)#([^/#.]+)$/.exec(key);
  if (!m) throw new Error(`invalid field key: ${key}`);
  const [, datasetKey, field] = m as unknown as [string, string, string];
  return { ...parseDatasetKey(datasetKey), datasetKey, field: decodeSegment(field) };
}

/**
 * Policy and data-domain match path: `<source>/<nsPath>/<dataset>#<field>` with raw
 * identifiers. As in keys, `_` is the empty namespace and a one-segment namespace
 * named `_` is `%5F`, so a rule on one never covers the other.
 */
export function policyPath(source: string, namespace: readonly string[], dataset?: string, field?: string): string {
  const ns = namespace.length === 0 ? '_' : namespace.length === 1 && namespace[0] === '_' ? '%5F' : namespace.join('.');
  let path = `${source}/${ns}`;
  if (dataset !== undefined) path += `/${dataset}`;
  if (field !== undefined) path += `#${field}`;
  return path;
}

/** Splits a fully qualified dataset name from a payload into namespace segments and name. */
export function splitFqn(fqn: string, namespacePath: string): { namespace: string[]; name: string } {
  const prefix = namespacePath === '' ? '' : `${namespacePath}.`;
  if (!fqn.startsWith(prefix)) throw new Error(`fqn ${fqn} not in namespace ${namespacePath}`);
  return { namespace: namespacePath === '' ? [] : namespacePath.split('.'), name: fqn.slice(prefix.length) };
}
