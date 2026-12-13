import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { daxToSql, parseLookml, parseTmdl, physicalTableOf, readCube, readLookml, readPowerBi } from '../src/index.ts';

// Semantic-model readers against the demo warehouse fixtures and edge cases of
// each format. Measures become SQL on one table; joins become join hints.

const fixtures = fileURLToPath(new URL('../../../fixtures/demo-warehouse/', import.meta.url));
const sqlOf = (r: { artifacts: Array<{ path: string; sql: string | null }> }, path: string) => r.artifacts.find((a) => a.path.endsWith(path))?.sql;

describe('LookML', () => {
  it('parses blocks, lists, strings, comments and raw SQL', () => {
    const doc = parseLookml('# c\nview: v {\n  sql_table_name: a.b ;;\n  dimension: x { sql: ${TABLE}.x ;; }\n  measure: m { type: sum filters: [x: "a,b", y: "-NULL"] sql: ${x} ;; }\n}');
    const view = doc.pairs[0]![1] as { name: string; pairs: Array<[string, unknown]> };
    expect(view.name).toBe('v');
    expect(view.pairs.map(([k]) => k)).toEqual(['sql_table_name', 'dimension', 'measure']);
    expect(view.pairs[0]![1]).toBe('a.b');
  });

  it('turns measures and explores into SQL and joins', async () => {
    const r = await readLookml({ projectDir: join(fixtures, 'lookml') });
    expect(sqlOf(r, '#orders.booked_revenue')).toBe("SELECT sum(gross_amount) FROM core.orders WHERE status IN ('completed', 'shipped')");
    expect(sqlOf(r, '#orders.order_count')).toBe("SELECT count(*) FROM core.orders WHERE status <> 'cancelled'");
    expect(sqlOf(r, '#orders.discount_rate')).toBe('SELECT (sum(discount_amount)) / NULLIF((sum(gross_amount)), 0) FROM core.orders');
    expect(sqlOf(r, '#customers.customer_count')).toBe('SELECT count(DISTINCT customer_id) FROM core.customers');
    // Hidden helper measures stay out.
    expect(r.artifacts.some((a) => a.path.endsWith('total_gross'))).toBe(false);
    const explore = r.artifacts.find((a) => a.path.endsWith('#explore.orders'));
    expect(explore?.joins).toEqual([{ left: { namespace: ['core'], name: 'orders' }, right: { namespace: ['core'], name: 'customers' }, on: [['customer_id', 'customer_id']] }]);
    expect(r.warnings).toEqual([]);
  });

  it('skips what it cannot translate and says so', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lkml-'));
    await writeFile(join(dir, 'x.view.lkml'), 'view: x {\n  derived_table: { sql: SELECT 1 ;; }\n  measure: a { type: sum sql: ${TABLE}.a ;; }\n}\nview: y {\n  measure: p { type: percentile percentile: 90 sql: ${TABLE}.v ;; }\n  measure: q { type: sum sql: ${other.v} ;; }\n}\n');
    const r = await readLookml({ projectDir: dir });
    expect(r.artifacts).toEqual([]);
    expect(r.warnings[0]).toMatch(/3 measure/);
  });
});

describe('Cube', () => {
  it('reads YAML and JS models, filters and joins', async () => {
    const r = await readCube({ modelDir: join(fixtures, 'cube') });
    expect(sqlOf(r, '#orders.net_sales')).toBe("SELECT sum(net_amount) FROM core.orders WHERE status = 'completed'");
    expect(sqlOf(r, '#orders.completed_orders')).toBe("SELECT count(*) FROM core.orders WHERE status = 'completed'");
    expect(sqlOf(r, '#refunds.refunded_amount')).toBe('SELECT sum(amount) FROM core.refunds');
    expect(sqlOf(r, '#customers.enterprise_customers')).toBe("SELECT count(DISTINCT customer_id) FROM core.customers WHERE segment = 'enterprise'");
    const joins = r.artifacts.flatMap((a) => a.joins ?? []);
    expect(joins).toContainEqual({ left: { namespace: ['core'], name: 'refunds' }, right: { namespace: ['core'], name: 'orders' }, on: [['order_id', 'order_id']] });
    expect(joins).toContainEqual({ left: { namespace: ['core'], name: 'orders' }, right: { namespace: ['core'], name: 'customers' }, on: [['customer_id', 'customer_id']] });
  });

  it('evaluates JS models without reaching the host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cube-'));
    await writeFile(join(dir, 'a.js'), "cube(`a`, { sql_table: `s.a`, measures: { n: { type: `count` }, p: { sql: `${typeof process}`, type: `sum` } } });");
    await writeFile(join(dir, 'b.js'), 'process.exit(1); require("fs").rmSync("/")');
    const r = await readCube({ modelDir: dir });
    expect(sqlOf(r, '#a.n')).toBe('SELECT count(*) FROM s.a');
    // `process` is a free name in the sandbox, so it renders as a template, never the real object.
    expect(sqlOf(r, '#a.p')).toBe('SELECT sum(function) FROM s.a');
  });
});

describe('Power BI', () => {
  it('reads a TMDL model: measures, partitions, relationships', async () => {
    const r = await readPowerBi({ modelPath: join(fixtures, 'powerbi') });
    expect(sqlOf(r, '#Payments.Collected amount')).toBe('SELECT sum(amount) FROM core.payments');
    expect(sqlOf(r, '#Payments.Card share')).toBe("SELECT (sum(CASE WHEN method = 'card' THEN amount END)) / NULLIF(sum(amount), 0) FROM core.payments");
    expect(sqlOf(r, '#Payments.Paid orders')).toBe('SELECT count(DISTINCT order_id) FROM core.payments');
    expect(r.artifacts.find((a) => a.name === 'Collected amount')?.description).toBe('Money collected across all payment methods');
    expect(r.artifacts.flatMap((a) => a.joins ?? [])).toEqual([{ left: { namespace: ['core'], name: 'payments' }, right: { namespace: ['core'], name: 'orders' }, on: [['order_id', 'order_id']] }]);
    expect(r.warnings[0]).toMatch(/1 measure/);
  });

  it('reads TMSL (model.bim)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bim-'));
    const bim = {
      model: {
        tables: [
          { name: 'Sales', columns: [{ name: 'Amount', sourceColumn: 'amount' }, { name: 'Region', sourceColumn: 'region' }], measures: [{ name: 'EU sales', expression: ['CALCULATE(', '  SUM(Sales[Amount]),', '  Sales[Region] IN {"DE", "FR"}', ')'] }], partitions: [{ source: { type: 'm', expression: 'let S = Snowflake.Databases("x"), D = S{[Name="DB",Kind="Database"]}[Data], Sc = D{[Name="PUBLIC",Kind="Schema"]}[Data], T = Sc{[Name="SALES",Kind="Table"]}[Data] in T' } }] },
        ],
        relationships: [],
      },
    };
    await writeFile(join(dir, 'model.bim'), JSON.stringify(bim));
    const r = await readPowerBi({ modelPath: join(dir, 'model.bim') });
    expect(r.artifacts[0]?.sql).toBe("SELECT sum(amount) FROM PUBLIC.SALES WHERE region IN ('DE', 'FR')");
  });

  it('translates the common DAX subset and refuses the rest', () => {
    const table = { name: 'T', file: 't', physical: { namespace: ['s'], name: 't' }, columns: [{ name: 'Qty', source: 'qty' }, { name: 'Price', source: 'price' }, { name: 'Kind', source: 'kind' }], measures: [{ name: 'Revenue', expression: 'SUMX(T, T[Qty] * T[Price])', description: null }] };
    const ctx = { table, tables: new Map([['T', table]]), depth: 0 };
    expect(daxToSql('SUMX(T, T[Qty] * T[Price])', ctx)).toEqual({ select: 'sum(qty * price)', where: [] });
    expect(daxToSql('[Revenue] / COUNTROWS(T)', ctx)?.select).toBe('(sum(qty * price)) / count(*)');
    expect(daxToSql('CALCULATE([Revenue], T[Kind] <> "x" && T[Qty] > 1)', ctx)).toEqual({ select: '(sum(qty * price))', where: ["kind <> 'x' AND qty > 1"] });
    expect(daxToSql('TOTALYTD([Revenue], T[Date])', ctx)).toBeNull();
    expect(daxToSql('SUM(Other[Qty])', ctx)).toBeNull();
  });

  it('parses TMDL names, fences and doc comments', () => {
    const [t] = parseTmdl("table 'Order Items'\n\t/// Units sold\n\tmeasure Units =\n\t\t\t```\n\t\t\tSUM('Order Items'[qty])\n\t\t\t```\n\t\tformatString: 0\n\tcolumn qty\n\t\tsourceColumn: quantity\n");
    expect(t?.name).toBe('Order Items');
    expect(t?.children[0]).toMatchObject({ kind: 'measure', name: 'Units', value: "SUM('Order Items'[qty])", description: 'Units sold', props: { formatString: '0' } });
    expect(t?.children[1]?.props).toEqual({ sourceColumn: 'quantity' });
    expect(physicalTableOf('Source{[Schema="dbo",Item="Orders"]}[Data]')).toEqual({ namespace: ['dbo'], name: 'Orders' });
  });

  it('parses a fence that opens on the `=` line, as Power BI Desktop saves it', () => {
    const text = "table Sales\n\tmeasure Margin = ```\n\t\t\tSUMX (\n\t\t\t    Sales,\n\t\t\t    Sales[Qty] * Sales[Price]\n\t\t\t)\n\t\t\t```\n\t\tformatString: 0\n\n\t\tkpi\n\t\t\ttargetExpression = ```\n\t\t\t\t[Margin]\n\t\t\t\t```\n\n\tcolumn Qty\n\t\tsourceColumn: qty\n";
    const [t] = parseTmdl(text);
    expect(t?.children[0]).toMatchObject({ kind: 'measure', name: 'Margin', props: { formatString: '0' } });
    expect(t?.children[0]?.value).toBe('SUMX (\n\t\t\t    Sales,\n\t\t\t    Sales[Qty] * Sales[Price]\n\t\t\t)');
    expect(t?.children[1]).toMatchObject({ kind: 'column', name: 'Qty', props: { sourceColumn: 'qty' } });
  });

  it('reads bare [Column] references and skips calculated columns', () => {
    const table = {
      name: 'Sales',
      file: 't',
      physical: { namespace: ['dbo'], name: 'FactSales' },
      columns: [{ name: 'SalesAmount', source: 'SalesAmount' }, { name: 'Qty', source: 'qty' }, { name: 'Region', source: 'region' }, { name: 'Margin', source: 'Margin', calculated: true }],
      measures: [{ name: 'Total', expression: 'SUM([SalesAmount])', description: null }],
    };
    const ctx = { table, tables: new Map([['Sales', table]]), depth: 0 };
    expect(daxToSql('SUM([SalesAmount])', ctx)).toEqual({ select: 'sum(SalesAmount)', where: [] });
    expect(daxToSql('DISTINCTCOUNT([Qty])', ctx)?.select).toBe('count(DISTINCT qty)');
    expect(daxToSql('SUMX(Sales, [Qty] * 2)', ctx)?.select).toBe('sum(qty * 2)');
    expect(daxToSql('CALCULATE([Total], [Region] = "EU")', ctx)).toEqual({ select: '(sum(SalesAmount))', where: ["region = 'EU'"] });
    // [Total] is a measure, so it is not mistaken for a column.
    expect(daxToSql('[Total] * 2', ctx)?.select).toBe('(sum(SalesAmount)) * 2');
    expect(daxToSql('SUM([Margin])', ctx)).toBeNull();
    expect(daxToSql('SUM([Missing])', ctx)).toBeNull();
  });

  it('marks calculated columns in TMSL and TMDL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'calc-'));
    const m = 'let S = Sql.Database("h", "d"), T = S{[Schema="dbo",Item="FactSales"]}[Data] in T';
    const bim = { model: { tables: [{ name: 'Sales', columns: [{ name: 'Amount', sourceColumn: 'Amount' }, { type: 'calculated', name: 'Margin', expression: '[Amount] * 0.1' }], measures: [{ name: 'Total', expression: 'SUM([Amount])' }, { name: 'Total margin', expression: 'SUM([Margin])' }], partitions: [{ source: { type: 'm', expression: m } }] }], relationships: [] } };
    await writeFile(join(dir, 'model.bim'), JSON.stringify(bim));
    const r = await readPowerBi({ modelPath: join(dir, 'model.bim') });
    expect(r.artifacts.map((a) => a.sql)).toEqual(['SELECT sum(Amount) FROM dbo.FactSales']);
    expect(r.warnings[0]).toMatch(/1 measure/);
    const [t] = parseTmdl('table Sales\n\tcolumn Margin = [Amount] * 0.1\n\tcolumn Amount\n\t\tsourceColumn: Amount\n');
    expect(t?.children.map((c) => c.value)).toEqual(['[Amount] * 0.1', null]);
  });
});
