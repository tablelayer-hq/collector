import { MongoClient, type Collection, type Db, type Document } from 'mongodb';
import type { RawField } from '@ctx/policy';
import type { LogicalType } from '@ctx/protocol';
import { CLIENT_TIMEOUT_GRACE_MS, DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS, type Connector, type ExtractOptions, type JoinEvidence, type JoinEvidenceInput, type RawDataset, type RawSource, type SourceTimeouts, type TestReport } from './types.ts';

// MongoDB connector (namespace [database], collections as datasets). There is
// no declared schema, so fields are inferred from a $sample of documents; the
// sampled values stay in memory and reach the payload only through the
// redactor. Top values and ranges are kept only in scan mode.

export interface MongoDbConfig extends SourceTimeouts {
  connectionString: string;
  /** Documents sampled per collection to infer fields. */
  sampleDocuments?: number | undefined;
}

const SYSTEM_DATABASES = new Set(['admin', 'local', 'config']);
const TOP_K = 51;
const MAX_DEPTH = 3;
const DISTINCT_CAP = 50_000; // per path, to bound memory on wide samples

type BsonKind = 'string' | 'int' | 'long' | 'double' | 'decimal' | 'bool' | 'date' | 'objectId' | 'uuid' | 'binData' | 'timestamp' | 'object' | 'array' | 'null' | 'other';

const LOGICAL: Record<BsonKind, LogicalType> = {
  string: 'string',
  int: 'integer',
  long: 'integer',
  double: 'number',
  decimal: 'number',
  bool: 'boolean',
  date: 'timestamp',
  objectId: 'string',
  uuid: 'uuid',
  binData: 'binary',
  timestamp: 'timestamp',
  object: 'json',
  array: 'array',
  null: 'other',
  other: 'other',
};
const SCALAR = new Set<BsonKind>(['string', 'int', 'long', 'double', 'decimal', 'bool', 'date', 'objectId', 'uuid']);

/** BSON type of a value read with promoteValues: false (numbers keep their wrappers). */
function kindOf(v: unknown): BsonKind {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'double';
  if (typeof v === 'bigint') return 'long';
  if (v instanceof Date) return 'date';
  if (Array.isArray(v)) return 'array';
  const bson = (v as { _bsontype?: string })._bsontype;
  switch (bson) {
    case undefined:
      return 'object';
    case 'Int32':
      return 'int';
    case 'Long':
      return 'long';
    case 'Double':
      return 'double';
    case 'Decimal128':
      return 'decimal';
    case 'ObjectId':
      return 'objectId';
    case 'Binary':
      return (v as { sub_type?: number }).sub_type === 4 ? 'uuid' : 'binData';
    case 'Timestamp':
      return 'timestamp';
    case 'Boolean':
      return 'bool';
    default:
      return 'other';
  }
}

/** A comparable plain value for distinct counting and top values. */
function plain(v: unknown, kind: BsonKind): string | number | boolean | null {
  switch (kind) {
    case 'string':
    case 'bool':
      return v as string | boolean;
    case 'int':
    case 'double':
      return typeof v === 'number' ? v : Number((v as { valueOf(): number }).valueOf());
    case 'long': {
      const n = Number(String(v));
      return Number.isSafeInteger(n) ? n : String(v);
    }
    case 'decimal':
    case 'objectId':
      return String(v);
    case 'uuid':
      return (v as { toUUID?: () => { toString(): string } }).toUUID?.().toString() ?? null;
    case 'date':
      return Number.isNaN((v as Date).getTime()) ? null : (v as Date).toISOString();
    default:
      return null;
  }
}

interface PathStats {
  first: number;
  present: number;
  kinds: Map<BsonKind, number>;
  values: Map<string, { v: string | number | boolean; n: number }>;
  overflow: boolean;
  lengthSum: number;
  lengthCount: number;
  min: string | number | null;
  max: string | number | null;
}

/**
 * Field inference over sampled documents: dotted paths to depth 3, the majority
 * BSON type per path, null fraction and distinct counts within the sample.
 * Sub-documents inside arrays contribute to the same dotted path, as in queries.
 */
export function inferMongoFields(docs: Document[], options: { topValues: boolean; comments?: Map<string, string> }): RawField[] {
  const paths = new Map<string, PathStats>();
  let order = 0;
  const visit = (doc: Document, prefix: string, depth: number, seen: Set<string>) => {
    for (const [key, value] of Object.entries(doc)) {
      const path = prefix ? `${prefix}.${key}` : key;
      let s = paths.get(path);
      if (!s) {
        s = { first: order++, present: 0, kinds: new Map(), values: new Map(), overflow: false, lengthSum: 0, lengthCount: 0, min: null, max: null };
        paths.set(path, s);
      }
      const kind = kindOf(value);
      if (kind !== 'null' && !seen.has(path)) {
        seen.add(path);
        s.present++;
      }
      s.kinds.set(kind, (s.kinds.get(kind) ?? 0) + 1);
      const p = plain(value, kind);
      if (p !== null) {
        const k = `${typeof p}:${String(p)}`;
        const e = s.values.get(k);
        if (e) e.n++;
        else if (s.values.size < DISTINCT_CAP) s.values.set(k, { v: p, n: 1 });
        else s.overflow = true;
        if (typeof p === 'string') {
          s.lengthSum += p.length;
          s.lengthCount++;
        }
        if (typeof p !== 'boolean') {
          if (s.min === null || p < s.min) s.min = p;
          if (s.max === null || p > s.max) s.max = p;
        }
      }
      if (depth < MAX_DEPTH) {
        if (kind === 'object') visit(value as Document, path, depth + 1, seen);
        if (kind === 'array') for (const item of value as unknown[]) if (kindOf(item) === 'object') visit(item as Document, path, depth + 1, seen);
      }
    }
  };
  for (const doc of docs) visit(doc, '', 1, new Set());

  const total = docs.length;
  return [...paths.entries()]
    .sort((a, b) => (a[0] === '_id' ? -1 : b[0] === '_id' ? 1 : a[1].first - b[1].first))
    .map(([name, s], i): RawField => {
      const typed = [...s.kinds.entries()].filter(([k]) => k !== 'null').sort((a, b) => b[1] - a[1]);
      const kind: BsonKind = typed[0]?.[0] ?? 'null';
      // int and long (or double) mixes are common for the same field; they are still numbers.
      const numeric = typed.every(([k]) => k === 'int' || k === 'long' || k === 'double' || k === 'decimal');
      const logicalType = numeric && typed.some(([k]) => k === 'double' || k === 'decimal') ? 'number' : LOGICAL[kind];
      const distinct = s.overflow || !SCALAR.has(kind) ? null : s.values.size;
      const field: RawField = {
        name,
        ordinal: i + 1,
        nativeType: typed.length > 1 && !numeric ? `${kind} (mixed: ${typed.map(([k]) => k).join(', ')})` : kind,
        logicalType,
        nullable: name !== '_id',
        comment: options.comments?.get(name) ?? null,
        stats: { nullFraction: total ? (total - s.present) / total : 0, distinctCount: distinct, avgLength: s.lengthCount ? s.lengthSum / s.lengthCount : null, quality: 'sampled' },
        // Distinct within the sample is compared with the sample size, not the collection size.
        rowCount: total,
      };
      // Low cardinality: at most 50 values, and values repeat within the sample (a small
      // sample of unique ids or emails stays under 50 without being categorical).
      if (options.topValues && SCALAR.has(kind) && distinct !== null && distinct <= TOP_K - 1 && distinct * 2 <= s.present) {
        field.topValues = [...s.values.values()].sort((a, b) => b.n - a.n || String(a.v).localeCompare(String(b.v))).map((x) => ({ v: x.v, n: x.n }));
        if (s.min !== null && s.max !== null && kind !== 'objectId' && kind !== 'uuid') field.range = { min: s.min, max: s.max };
      } else if (options.topValues && s.min !== null && s.max !== null && (logicalType === 'integer' || logicalType === 'number' || logicalType === 'timestamp')) {
        field.range = { min: s.min, max: s.max };
      }
      return field;
    });
}

/** Field descriptions from a $jsonSchema validator, by dotted path. */
function schemaComments(validator: Document | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (schema: Document | undefined, prefix: string, depth: number) => {
    const props = schema?.['properties'] as Record<string, Document> | undefined;
    if (!props || depth > MAX_DEPTH) return;
    for (const [k, v] of Object.entries(props)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (typeof v['description'] === 'string') out.set(path, v['description']);
      walk(v, path, depth + 1);
      if (v['items'] && typeof v['items'] === 'object') walk(v['items'] as Document, path, depth + 1);
    }
  };
  walk(validator?.['$jsonSchema'] as Document | undefined, '', 1);
  return out;
}

function selected(path: string[], options: ExtractOptions): boolean {
  const starts = (p: string[]) => p.every((seg, i) => path[i] === seg);
  if (options.exclude?.some(starts)) return false;
  return !options.include || options.include.length === 0 || options.include.some(starts);
}

/**
 * Why a MongoDB call failed: `auth` for a refused login (code 18, AuthenticationFailed),
 * `permission` for a missing privilege (13), `timeout` for an exceeded time limit or a
 * server that stopped answering, `network` when the host cannot be reached.
 */
export function mongoErrorClass(err: unknown): string {
  const e = err as { code?: number; codeName?: string; name?: string; message?: string; cause?: unknown } | null;
  const text = `${e?.message ?? ''} ${String((e?.cause as Error | undefined)?.message ?? '')}`;
  if (e?.code === 18 || e?.codeName === 'AuthenticationFailed' || /Authentication failed/i.test(text)) return 'auth';
  if (e?.code === 13 || e?.codeName === 'Unauthorized') return 'permission';
  if (e?.code === 50 || /Timeout/i.test(e?.name ?? '')) return 'timeout';
  if (/MongoServerSelectionError|MongoNetworkError/.test(e?.name ?? '')) return /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN/.test(text) ? 'network' : /timed out|timeout/i.test(text) ? 'timeout' : 'network';
  return 'other';
}

export class MongoDbConnector implements Connector {
  readonly kind = 'mongodb' as const;
  readonly dialect = null;
  private readonly client: MongoClient;
  private readonly sampleDocuments: number;
  /** Server-side limit of each operation (maxTimeMS). */
  private readonly timeoutMs: number;
  private connected: Promise<MongoClient> | null = null;

  constructor(config: MongoDbConfig) {
    const connectMs = config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.timeoutMs = config.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
    this.client = new MongoClient(config.connectionString, {
      appName: 'metadata-collector',
      readPreference: 'secondaryPreferred',
      connectTimeoutMS: connectMs,
      serverSelectionTimeoutMS: connectMs,
      // The client-side guard: a socket with no answer past the server's limit fails the call.
      socketTimeoutMS: this.timeoutMs + CLIENT_TIMEOUT_GRACE_MS,
      maxPoolSize: 2,
    });
    this.sampleDocuments = Math.min(Math.max(Math.floor(config.sampleDocuments ?? 1000), 10), 100_000);
  }

  private connect(): Promise<MongoClient> {
    this.connected ??= this.client.connect().catch((err: unknown) => {
      this.connected = null;
      throw err;
    });
    return this.connected;
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  async test(): Promise<TestReport> {
    try {
      const client = await this.connect();
      await client.db('admin').command({ ping: 1 });
      await client.db('admin').admin().listDatabases({ nameOnly: true, authorizedDatabases: true });
    } catch (err) {
      return { connected: false, features: { catalog: false, scan: false, usage: false, explain: false }, missingGrants: [], errorClass: mongoErrorClass(err) };
    }
    const status = await this.client
      .db('admin')
      .command({ connectionStatus: 1, showPrivileges: true })
      .catch(() => null);
    const auth = status?.['authInfo'] as { authenticatedUsers?: unknown[]; authenticatedUserPrivileges?: Array<{ resource: Document; actions: string[] }> } | undefined;
    // Without access control nobody is authenticated and every action is allowed.
    const open = (auth?.authenticatedUsers?.length ?? 0) === 0 && status !== null;
    const privileges = auth?.authenticatedUserPrivileges ?? [];
    const onUserData = (r: Document) => r['anyResource'] === true || (typeof r['db'] === 'string' && !SYSTEM_DATABASES.has(r['db']) && typeof r['collection'] === 'string' && !r['collection'].startsWith('system.'));
    const find = open || privileges.some((p) => p.actions.includes('find') && onUserData(p.resource));
    const missing: string[] = [];
    if (!find) missing.push('find on included databases (field inference, scan mode, join evidence)');
    return { connected: true, features: { catalog: true, scan: find, usage: false, explain: false }, missingGrants: missing };
  }

  grantsScript(mode: 'catalog' | 'scan'): string {
    void mode; // fields are inferred from sampled documents, so both modes need find
    return [
      '// Role and user for the metadata collector (run in mongosh as a user administrator).',
      '// find is needed in both modes: fields are inferred from a sample of documents.',
      "db.getSiblingDB('admin').createRole({",
      "  role: 'metadataCollector',",
      "  privileges: [{ resource: { db: ':database', collection: '' }, actions: ['find', 'listCollections', 'listIndexes', 'collStats', 'dbStats'] }],",
      '  roles: [],',
      '});',
      "db.getSiblingDB('admin').createUser({ user: 'metadata_collector', pwd: passwordPrompt(), roles: ['metadataCollector'] });",
    ].join('\n');
  }

  async extract(options: ExtractOptions): Promise<RawSource> {
    const client = await this.connect();
    const { databases } = await client.db('admin').admin().listDatabases({ nameOnly: true, authorizedDatabases: true });
    const included = databases
      .map((d) => d.name)
      .filter((n) => !SYSTEM_DATABASES.has(n) && selected([n], options))
      .sort();
    const datasets: RawDataset[] = [];
    const failedNamespaces: string[][] = [];
    for (const name of included) {
      try {
        datasets.push(...(await this.extractDatabase(client.db(name), options)));
      } catch {
        failedNamespaces.push([name]);
      }
    }
    return { namespaces: included.map((n) => ({ path: [n], comment: null })), datasets, lineage: [], usage: [], artifacts: [], failedNamespaces };
  }

  private async extractDatabase(db: Db, options: ExtractOptions): Promise<RawDataset[]> {
    const infos = (await db.listCollections({}, { nameOnly: false, authorizedCollections: true }).toArray()).filter((c) => !c.name.startsWith('system.')).sort((a, b) => a.name.localeCompare(b.name));
    const out: RawDataset[] = [];
    for (const info of infos) {
      const isView = info.type === 'view';
      const coll = db.collection(info.name);
      const indexes = isView ? [] : await coll.listIndexes().toArray().catch(() => [] as Document[]);
      const rows = isView ? null : await coll.estimatedDocumentCount({ maxTimeMS: this.timeoutMs }).catch(() => null);
      const docs = await coll
        .aggregate([{ $sample: { size: this.sampleDocuments } }], { maxTimeMS: this.timeoutMs, allowDiskUse: false, promoteValues: false, promoteLongs: false })
        .toArray()
        .catch(() => null);
      const options_ = (info as { options?: Document }).options;
      const ds: RawDataset = {
        namespace: [db.databaseName],
        name: info.name,
        kind: isView ? 'view' : 'table',
        rowCount: rows,
        rowCountQuality: rows === null ? null : 'estimated',
        comment: typeof options_?.['validator']?.['$jsonSchema']?.['description'] === 'string' ? options_['validator']['$jsonSchema']['description'] : null,
        freshnessAt: isView ? null : await this.newestInsert(coll),
        keys: {
          primary: isView ? [] : ['_id'],
          // A partial unique index constrains only some documents, so it is not a key.
          unique: indexes.filter((ix) => ix['unique'] === true && ix['name'] !== '_id_' && !ix['partialFilterExpression']).map((ix) => Object.keys(ix['key'] as Document)),
          foreign: [],
        },
        fields: docs === null ? [] : inferMongoFields(docs, { topValues: options.scanAllowed && options.profile === 'scan', comments: schemaComments(options_?.['validator'] as Document | undefined) }),
      };
      if (docs === null && !isView) throw new Error(`cannot sample ${db.databaseName}.${info.name}`);
      out.push(ds);
    }
    return out;
  }

  /** Insert time of the newest document, when _id is an ObjectId (only the timestamp is kept). */
  private async newestInsert(coll: Collection): Promise<string | null> {
    const doc = await coll
      .find({}, { projection: { _id: 1 }, sort: { _id: -1 }, limit: 1, maxTimeMS: this.timeoutMs })
      .next()
      .catch(() => null);
    const id = doc?.['_id'] as { _bsontype?: string; getTimestamp?: () => Date } | undefined;
    return id?._bsontype === 'ObjectId' && id.getTimestamp ? id.getTimestamp().toISOString() : null;
  }

  /**
   * Runs a read-only aggregation for a pipeline `query` step, with the source's
   * `maxTimeMS` and a cap one above `maxRows`. Stages and operators that write or run
   * server-side JavaScript are refused.
   */
  async readAggregate(input: { database?: string | undefined; collection: string; pipeline: Document[] }, options: { maxRows: number }): Promise<Document[]> {
    const banned = findBannedMongoOperator(input.pipeline);
    if (banned) throw Object.assign(new Error(`aggregation operator ${banned} is not allowed in a pipeline query`), { code: 'unsupported' });
    const client = await this.connect();
    const db = input.database ? client.db(input.database) : client.db();
    return db
      .collection(input.collection)
      .aggregate([...input.pipeline, { $limit: Math.floor(options.maxRows) + 1 }], { maxTimeMS: this.timeoutMs, allowDiskUse: false })
      .toArray();
  }

  /**
   * Containment of left values in right, by aggregation: a seeded, hash-ordered
   * sample of distinct left keys is matched against the right collection.
   */
  async joinEvidence(input: JoinEvidenceInput): Promise<JoinEvidence> {
    const client = await this.connect();
    const left = client.db(input.left.dataset.namespace[0]!).collection(input.left.dataset.name);
    const right = client.db(input.right.dataset.namespace[0]!).collection(input.right.dataset.name);
    const n = Math.max(1, Math.min(Math.floor(input.sampleSize), 10_000));
    const lf = input.left.fields;
    const rf = input.right.fields;
    const present = (fields: string[]) => Object.fromEntries(fields.map((f) => [f, { $exists: true, $ne: null }]));
    const keyOf = (fields: string[]) => (fields.length === 1 ? `$${fields[0]}` : Object.fromEntries(fields.map((f, i) => [`k${i}`, `$${f}`])));
    const opts = { maxTimeMS: this.timeoutMs, allowDiskUse: true };
    // Large collections: distinct keys from a document sample instead of a full pass.
    const leftRows = await left.estimatedDocumentCount().catch(() => 0);
    const docSample = Math.max(n * 10, 100_000);
    const head = leftRows > docSample ? [{ $sample: { size: docSample } }] : [];
    const [l] = await left
      .aggregate(
        [
          ...head,
          { $match: present(lf) },
          { $group: { _id: keyOf(lf) } },
          {
            $facet: {
              total: [{ $count: 'n' }],
              keys: [{ $addFields: { h: { $toHashedIndexKey: { k: '$_id', s: Math.floor(input.seed) } } } }, { $sort: { h: 1 } }, { $limit: n }, { $project: { _id: 1 } }],
            },
          },
        ],
        opts,
      )
      .toArray();
    const keys = ((l?.['keys'] as Document[] | undefined) ?? []).map((d) => d['_id'] as unknown);
    const lDistinct = Number((l?.['total'] as Document[] | undefined)?.[0]?.['n'] ?? 0);
    const matchKeys = rf.length === 1 ? { [rf[0]!]: { $in: keys } } : { $or: keys.map((k) => Object.fromEntries(rf.map((f, i) => [f, (k as Document)[`k${i}`]]))) };
    const [m] = keys.length
      ? await right.aggregate([{ $match: matchKeys }, { $group: { _id: keyOf(rf) } }, { $count: 'n' }], opts).toArray()
      : [];
    const rightRows = await right.estimatedDocumentCount().catch(() => 0);
    const rHead = rightRows > docSample ? [{ $sample: { size: docSample } }] : [];
    const [r] = await right
      .aggregate([...rHead, { $match: present(rf) }, { $group: { _id: keyOf(rf), c: { $sum: 1 } } }, { $group: { _id: null, distinct: { $sum: 1 }, rows: { $sum: '$c' } } }], opts)
      .toArray();
    const matched = Number(m?.['n'] ?? 0);
    const rRows = Number(r?.['rows'] ?? 0);
    return {
      containment: keys.length ? matched / keys.length : 0,
      sampleSize: keys.length,
      matched,
      targetUniqueness: rRows ? Number(r?.['distinct'] ?? 0) / rRows : 0,
      quality: head.length === 0 && lDistinct <= n ? 'exact' : 'sampled',
    };
  }
}

const BANNED_MONGO_OPERATORS = new Set(['$out', '$merge', '$function', '$accumulator', '$where']);

/** The first write stage or server-side JavaScript operator anywhere in an aggregation, if any. */
export function findBannedMongoOperator(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = findBannedMongoOperator(v);
      if (hit) return hit;
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (BANNED_MONGO_OPERATORS.has(k)) return k;
      const hit = findBannedMongoOperator(v);
      if (hit) return hit;
    }
  }
  return null;
}
