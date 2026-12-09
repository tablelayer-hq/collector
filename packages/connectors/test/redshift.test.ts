import { describe, expect, it } from 'vitest';
import { RedshiftConnector, redshiftLogicalType, redshiftSslOptions, referencedFromRedshiftPlan } from '../src/redshift.ts';

// Pure checks: Redshift type names, SSL defaults, EXPLAIN text parsing, grants.

describe('redshift type mapping', () => {
  it.each([
    ['character varying(256)', 'string'],
    ['character(2)', 'string'],
    ['bpchar', 'string'],
    ['nvarchar(64)', 'string'],
    ['smallint', 'integer'],
    ['integer', 'integer'],
    ['bigint', 'integer'],
    ['numeric(18,2)', 'number'],
    ['double precision', 'number'],
    ['real', 'number'],
    ['boolean', 'boolean'],
    ['date', 'date'],
    ['timestamp without time zone', 'timestamp'],
    ['timestamp with time zone', 'timestamp'],
    ['timestamptz', 'timestamp'],
    ['time without time zone', 'time'],
    ['timetz', 'time'],
    ['super', 'json'],
    ['varbyte(1024)', 'binary'],
    ['binary varying(64)', 'binary'],
    ['geometry', 'other'],
    ['geography', 'other'],
    ['hllsketch', 'other'],
    ['interval year to month', 'other'],
    // Spectrum (Glue) types as SVV_ALL_COLUMNS reports them for external tables.
    ['string', 'string'],
    ['int', 'integer'],
    ['array<int>', 'array'],
    ['struct<a:int>', 'json'],
  ])('%s → %s', (native, logical) => {
    expect(redshiftLogicalType(native)).toBe(logical);
  });
});

describe('redshift SSL options', () => {
  const url = 'postgres://u:p@cluster.example.test:5439/dev';
  it('requires verified SSL by default', () => {
    expect(redshiftSslOptions(url)).toEqual({ connectionString: url, ssl: { rejectUnauthorized: true } });
  });
  it('turns SSL off only when the string says so', () => {
    expect(redshiftSslOptions(`${url}?sslmode=disable`)).toEqual({ connectionString: url, ssl: false });
    expect(redshiftSslOptions(`${url}?ssl=false&application_name=x`)).toEqual({ connectionString: `${url}?application_name=x`, ssl: false });
  });
  it('leaves explicit SSL settings to the driver', () => {
    expect(redshiftSslOptions(`${url}?sslmode=verify-full`)).toEqual({ connectionString: `${url}?sslmode=verify-full` });
  });
});

describe('redshift EXPLAIN parsing', () => {
  it('reads scanned tables and qualifies them from the statement', () => {
    const plan = [
      'XN Hash Join DS_DIST_NONE  (cost=6.25..80.00 rows=1000 width=16)',
      '  Hash Cond: ("outer".customer_id = "inner".customer_id)',
      '  ->  XN Seq Scan on orders o  (cost=0.00..20.00 rows=2000 width=12)',
      '  ->  XN Hash  (cost=5.00..5.00 rows=500 width=4)',
      '        ->  XN Seq Scan on customers c  (cost=0.00..5.00 rows=500 width=4)',
      '  ->  XN S3 Query Scan clicks  (cost=0.00..1.00 rows=1 width=8)',
    ];
    const sql = 'select c.region, count(*) from core.orders o join core.customers c on o.customer_id = c.customer_id join spectrum.clicks k on true group by 1';
    expect(referencedFromRedshiftPlan(plan, sql)).toEqual({ datasets: ['core.customers', 'core.orders', 'spectrum.clicks'], fields: [] });
  });
});

describe('redshift grants script', () => {
  it('covers schema usage, system tables and scan SELECT', async () => {
    const c = new RedshiftConnector({ connectionString: 'postgres://u:p@localhost:1/dev?sslmode=disable' });
    expect(c.grantsScript('catalog')).toMatch(/CREATE USER metadata_collector/);
    expect(c.grantsScript('catalog')).toMatch(/GRANT USAGE ON SCHEMA/);
    expect(c.grantsScript('catalog')).toMatch(/SYSLOG ACCESS UNRESTRICTED/);
    expect(c.grantsScript('catalog')).toMatch(/sys:monitor/);
    expect(c.grantsScript('catalog')).not.toMatch(/GRANT SELECT/);
    expect(c.grantsScript('scan')).toMatch(/GRANT SELECT ON ALL TABLES IN SCHEMA :schema/);
    await c.close();
  });
});
