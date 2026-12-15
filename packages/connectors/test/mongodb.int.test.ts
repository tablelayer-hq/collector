import { Int32, Long, MongoClient, ObjectId, type Document } from 'mongodb';
import { Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoDbConnector, inferMongoFields, type RawSource } from '../src/index.ts';
import { LoopbackContainer } from './containers.ts';

let container: StartedTestContainer;
let base: string;
let connector: MongoDbConnector;
let catalog: RawSource;
let scan: RawSource;
const customerIds = Array.from({ length: 40 }, () => new ObjectId());

beforeAll(async () => {
  container = await new LoopbackContainer('mongo:8.3.17', 'mongo')
    .withLoopbackPorts(27017)
    .withEnvironment({ MONGO_INITDB_ROOT_USERNAME: 'root', MONGO_INITDB_ROOT_PASSWORD: 'rootpw' })
    .withResourcesQuota({ memory: 1, cpu: 1 })
    .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/, 2))
    .withStartupTimeout(180_000)
    .start();
  base = `mongodb://%s@127.0.0.1:${container.getMappedPort(27017)}/?authSource=admin&directConnection=true`;
  const client = new MongoClient(base.replace('%s', 'root:rootpw'));
  const shop = client.db('shop');
  await shop.createCollection('customers', {
    validator: { $jsonSchema: { description: 'people who buy', properties: { email: { bsonType: 'string', description: 'contact address' } } } },
  });
  await shop.collection('customers').insertMany(
    customerIds.map((id, i) => ({
      _id: id,
      email: `user${i + 1}@example.test`,
      status: i % 4 === 0 ? 'inactive' : 'active',
      signup: new Date(Date.UTC(2024, 0, (i % 28) + 1, 10)),
      profile: { age: new Int32(20 + i), address: { city: i % 2 ? 'Lisbon' : 'Porto', geo: { lat: 38.7 } } },
      tags: ['a', 'b'],
      ...(i % 5 === 0 ? {} : { score: i / 2 }),
    })),
  );
  await shop.collection('customers').createIndex({ email: 1 }, { unique: true });
  await shop.collection('customers').createIndex({ status: 1, email: 1 }, { unique: true, partialFilterExpression: { status: 'inactive' } });
  await shop.collection('orders').insertMany(
    Array.from({ length: 120 }, (_, i) => ({
      _id: new Long(i + 1),
      customer_id: customerIds[i % 30]!,
      status: ['pending', 'shipped', 'cancelled'][i % 3],
      amount: i % 10 === 0 ? null : i % 2 ? i * 3.5 : new Int32(i),
      notes: `Leave at door ${i}`,
      items: [{ sku: `S${i % 7}`, qty: new Int32(1) }],
    })) as Document[],
  );
  await shop.createCollection('open_orders', { viewOn: 'orders', pipeline: [{ $match: { status: 'pending' } }] });
  await client.db('other').collection('misc').insertOne({ x: 1 });
  await client.close();
  connector = new MongoDbConnector({ connectionString: base.replace('%s', 'root:rootpw'), sampleDocuments: 1000 });
  catalog = await connector.extract({ profile: 'catalog', scanAllowed: false });
  scan = await connector.extract({ profile: 'scan', scanAllowed: true, include: [['shop']] });
}, 240_000);

afterAll(async () => {
  await connector?.close();
  await container?.stop();
});

const ds = (src: RawSource, name: string) => src.datasets.find((d) => d.name === name)!;
const field = (src: RawSource, table: string, name: string) => ds(src, table).fields.find((f) => f.name === name)!;

describe('MongoDB connector (real engine)', () => {
  it('reports features', async () => {
    expect(await connector.test()).toEqual({ connected: true, features: { catalog: true, scan: true, usage: false, explain: false }, missingGrants: [] });
    // A wrong password is a refused login (auth), not a missing privilege.
    const bad = new MongoDbConnector({ connectionString: base.replace('%s', 'root:wrong') });
    expect(await bad.test()).toMatchObject({ connected: false, errorClass: 'auth' });
    await bad.close();
    expect(connector.dialect).toBeNull();
    expect('validateSql' in connector).toBe(false);
  });

  it('lists databases without admin, local and config, and honours include', () => {
    expect(catalog.namespaces.map((n) => n.path)).toEqual([['other'], ['shop']]);
    expect(scan.namespaces.map((n) => n.path)).toEqual([['shop']]);
    expect(catalog.failedNamespaces).toEqual([]);
  });

  it('reads collections, views, keys and counts', () => {
    expect(catalog.datasets.map((d) => `${d.namespace.join('.')}.${d.name}:${d.kind}`).sort()).toEqual(['other.misc:table', 'shop.customers:table', 'shop.open_orders:view', 'shop.orders:table']);
    const customers = ds(catalog, 'customers');
    expect(customers).toMatchObject({ rowCount: 40, rowCountQuality: 'estimated', comment: 'people who buy', keys: { primary: ['_id'], unique: [['email']], foreign: [] } });
    expect(customers.freshnessAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(ds(catalog, 'open_orders')).toMatchObject({ rowCount: null, keys: { primary: [] } });
    expect(ds(catalog, 'open_orders').fields.map((f) => f.name)).toContain('status');
  });

  it('infers fields from a sample: paths, majority types and sample stats', () => {
    const names = ds(catalog, 'customers').fields.map((f) => f.name);
    expect(names).toEqual(['_id', 'email', 'status', 'signup', 'profile', 'profile.age', 'profile.address', 'profile.address.city', 'profile.address.geo', 'tags', 'score']);
    const t = (table: string, name: string) => [field(catalog, table, name).nativeType, field(catalog, table, name).logicalType];
    expect(t('customers', '_id')).toEqual(['objectId', 'string']);
    expect(t('customers', 'signup')).toEqual(['date', 'timestamp']);
    expect(t('customers', 'profile')).toEqual(['object', 'json']);
    expect(t('customers', 'profile.age')).toEqual(['int', 'integer']);
    expect(t('customers', 'tags')).toEqual(['array', 'array']);
    expect(t('orders', '_id')).toEqual(['long', 'integer']);
    expect(t('orders', 'amount')[1]).toBe('number');
    expect(t('orders', 'items.sku')).toEqual(['string', 'string']);
    expect(field(catalog, 'customers', 'email')).toMatchObject({ comment: 'contact address', nullable: true, rowCount: 40, stats: { nullFraction: 0, distinctCount: 40, quality: 'sampled' } });
    expect(field(catalog, 'customers', '_id').nullable).toBe(false);
    expect(field(catalog, 'customers', 'score').stats?.nullFraction).toBeCloseTo(8 / 40);
    expect(field(catalog, 'orders', 'amount').stats?.nullFraction).toBeCloseTo(12 / 120);
    expect(field(catalog, 'customers', 'status').topValues).toBeUndefined();
    expect(field(catalog, 'customers', 'status').range).toBeUndefined();
  });

  it('keeps top values for low-cardinality scalars only in scan mode', () => {
    expect(field(scan, 'orders', 'status').topValues).toEqual([{ v: 'cancelled', n: 40 }, { v: 'pending', n: 40 }, { v: 'shipped', n: 40 }]);
    expect(field(scan, 'customers', 'status').topValues).toEqual([{ v: 'active', n: 30 }, { v: 'inactive', n: 10 }]);
    expect(field(scan, 'customers', 'email').topValues).toBeUndefined();
    expect(field(scan, 'orders', 'notes').topValues).toBeUndefined();
    expect(field(scan, 'customers', 'profile').topValues).toBeUndefined();
    expect(field(scan, 'customers', 'signup').range).toEqual({ min: '2024-01-01T10:00:00.000Z', max: '2024-01-28T10:00:00.000Z' });
  });

  it('stops at depth 3 and treats mixed types by majority', () => {
    const fields = inferMongoFields([{ a: { b: { c: { d: 1 } } }, m: 'x' }, { m: 'y' }, { m: new Int32(3) }], { topValues: true });
    expect(fields.map((f) => f.name)).toEqual(['a', 'a.b', 'a.b.c', 'm']);
    expect(fields.find((f) => f.name === 'm')).toMatchObject({ nativeType: 'string (mixed: string, int)', logicalType: 'string' });
  });

  it('measures join containment by aggregation', async () => {
    const fk = await connector.joinEvidence({ left: { dataset: { namespace: ['shop'], name: 'orders' }, fields: ['customer_id'] }, right: { dataset: { namespace: ['shop'], name: 'customers' }, fields: ['_id'] }, sampleSize: 1000, seed: 7 });
    expect(fk).toEqual({ containment: 1, sampleSize: 30, matched: 30, targetUniqueness: 1, quality: 'exact' });
    const back = await connector.joinEvidence({ left: { dataset: { namespace: ['shop'], name: 'customers' }, fields: ['_id'] }, right: { dataset: { namespace: ['shop'], name: 'orders' }, fields: ['customer_id'] }, sampleSize: 40, seed: 7 });
    expect(back).toMatchObject({ containment: 30 / 40, sampleSize: 40, matched: 30, quality: 'exact' });
    expect(back.targetUniqueness).toBeCloseTo(30 / 120);
    const partial = await connector.joinEvidence({ left: { dataset: { namespace: ['shop'], name: 'customers' }, fields: ['_id'] }, right: { dataset: { namespace: ['shop'], name: 'orders' }, fields: ['customer_id'] }, sampleSize: 10, seed: 3 });
    expect(partial).toMatchObject({ sampleSize: 10, quality: 'sampled' });
    const again = await connector.joinEvidence({ left: { dataset: { namespace: ['shop'], name: 'customers' }, fields: ['_id'] }, right: { dataset: { namespace: ['shop'], name: 'orders' }, fields: ['customer_id'] }, sampleSize: 10, seed: 3 });
    expect(again.matched).toBe(partial.matched);
    const none = await connector.joinEvidence({ left: { dataset: { namespace: ['shop'], name: 'orders' }, fields: ['status'] }, right: { dataset: { namespace: ['other'], name: 'misc' }, fields: ['x'] }, sampleSize: 10, seed: 1 });
    expect(none).toMatchObject({ containment: 0, matched: 0 });
  });

  it('works with the grants script', async () => {
    const script = connector.grantsScript('catalog').replaceAll(':database', 'shop').replace('passwordPrompt()', "'collectorpw'");
    const res = await container.exec(['mongosh', '--quiet', '-u', 'root', '-p', 'rootpw', '--authenticationDatabase', 'admin', '--eval', script]);
    expect(res.exitCode).toBe(0);
    const limited = new MongoDbConnector({ connectionString: base.replace('%s', 'metadata_collector:collectorpw') });
    try {
      expect(await limited.test()).toEqual({ connected: true, features: { catalog: true, scan: true, usage: false, explain: false }, missingGrants: [] });
      const src = await limited.extract({ profile: 'scan', scanAllowed: true });
      expect(src.namespaces.map((n) => n.path)).toEqual([['shop']]);
      expect(src.failedNamespaces).toEqual([]);
      expect(ds(src, 'customers')).toMatchObject({ rowCount: 40, keys: { unique: [['email']] } });
      expect(ds(src, 'orders').fields.length).toBeGreaterThan(5);
    } finally {
      await limited.close();
    }
  });

  it('runs a read-only aggregation for a pipeline query step, capped one above maxRows', async () => {
    const docs = await connector.readAggregate({ database: 'shop', collection: 'orders', pipeline: [{ $match: { status: 'shipped' } }, { $project: { _id: 0, id: '$_id', amount: 1 } }] }, { maxRows: 10 });
    expect(docs).toHaveLength(11);
    expect(Object.keys(docs[0]!).sort()).toEqual(['amount', 'id']);
  });

  it('refuses write stages and server-side JavaScript before sending anything', async () => {
    for (const stage of [{ $out: 'x' }, { $merge: { into: 'x' } }, { $match: { $where: 'true' } }, { $addFields: { y: { $function: { body: 'return 1', args: [], lang: 'js' } } } }]) {
      await expect(connector.readAggregate({ database: 'shop', collection: 'orders', pipeline: [stage] }, { maxRows: 10 })).rejects.toThrow(/not allowed in a pipeline query/);
    }
    const client = new MongoClient(base.replace('%s', 'root:rootpw'));
    expect(await client.db('shop').listCollections({ name: 'x' }).toArray()).toEqual([]);
    await client.close();
  });
});
