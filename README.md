# Metadata collector

The collector is the only component that touches your data systems. It reads metadata
(names, types, keys, comments, statistics), applies a disclosure policy you can read,
and ships signed snapshots over outbound HTTPS to one host. Rows never leave your
network; field values leave only where the policy allows them, and never for fields
classified as personal, secret, financial or free text.

It also runs metric pipelines (`ctx.pipeline/1`): fetch from APIs and databases, join,
group and report in an in-memory DuckDB next to your sources. The result (the metric
values) stays on your side; only its ledger (row counts and guard outcomes) may be sent.
See [docs/pipelines.md](docs/pipelines.md).

## Packages

| Package | Purpose |
| --- | --- |
| `packages/protocol` | Wire contract: key grammar, disclosure policy, snapshot manifest and parts, tasks, signing, the pipeline protocol and its run ledger (JSON Schema in `schemas/`) |
| `packages/policy` | Policy matcher and resolver, field classifier, redactor, payload validator |
| `packages/connector-kit` | API connector spec format, HTTP runtime (auth, paging, rate limits, egress checks), the built-in catalog of SaaS connectors and their logos |
| `packages/connector-specs` | Connector specs maintained on top of the catalog (SAP S/4HANA, SAP Business One); data only, so the platform can list them |
| `packages/connectors` | Databases and warehouses (Postgres, Snowflake, BigQuery, Databricks, Redshift, MySQL, SQL Server, ClickHouse, MongoDB), API connectors, and semantic models: dbt, LookML, Cube, Power BI, Databricks metric views |
| `packages/pipeline` | Pipeline runner: planner, locked DuckDB session, step compilers, row ledger and guards, result destinations |
| `packages/collector` | CLI and daemon: `init`, `test`, `snapshot [--dry-run]`, `run`, `inspect`, `egress`, `policy explain`, `pipeline validate\|explain\|run` |
| `packages/brand` | Product names, binary names and env prefixes, read from `brand/brand.json` |

## Read the payload before it ships

```sh
pnpm install
node packages/collector/src/cli.ts snapshot --dry-run -c collector.yaml --out ./payload
node packages/collector/src/cli.ts inspect ./payload/warehouse
```

`--dry-run` writes the exact compressed bytes that would be sent, a readable copy of
each part, and an entry per request in the local egress log. The log also lists every
source the collector connects to, by host and port only (`kind: source`).

## Databases and warehouses

| Kind | How it connects | Metadata | Statistics (scan mode) | Usage and lineage | Validation |
| --- | --- | --- | --- | --- | --- |
| `postgres` | `pg` driver | pg_catalog, declared keys, comments | pg_stats, or exact aggregates | pg_stat_statements | `EXPLAIN` in a read-only transaction, one statement |
| `snowflake` | SQL API v2, key-pair JWT or programmatic access token | INFORMATION_SCHEMA, `SHOW … KEYS` | `SAMPLE (n ROWS)` | ACCOUNT_USAGE access and query history | `EXPLAIN USING TEXT` |
| `bigquery` | REST API, service-account key or access token | INFORMATION_SCHEMA incl. nested field paths, table constraints | `TABLESAMPLE SYSTEM`, with a bytes-billed cap | INFORMATION_SCHEMA.JOBS_BY_PROJECT | dry run |
| `databricks` | SQL Statement Execution API, OAuth M2M or token | Unity Catalog information_schema, declared keys, metric views | `TABLESAMPLE (n ROWS)` | system.access.table_lineage, system.query.history | `EXPLAIN EXTENDED` |
| `redshift` | `pg` driver, SSL by default | svv_all_* views, declared keys, svv_table_info estimates | random sample (no TABLESAMPLE) | sys_query_history, falling back to stl_query | `EXPLAIN` in a read-only transaction |
| `mysql` | `mysql2`, TLS when the server offers it; `?ssl=true` for verified TLS (below) | information_schema, keys, column histograms | bounded sample | performance_schema statement digests | `EXPLAIN` in a read-only transaction |
| `sqlserver` | `mssql` (TDS), TLS verified by default; SQL login or Microsoft Entra ID | sys catalog views, declared keys and unique indexes, `MS_Description` | statistics histograms, or `TABLESAMPLE SYSTEM` | Query Store | `SET SHOWPLAN_XML` (compiles, never runs), one `SELECT` |
| `clickhouse` | HTTP interface, `readonly` on every query | system.tables and columns, primary and sorting keys | bounded sample | system.query_log | `EXPLAIN SYNTAX` and `EXPLAIN PLAN` |
| `mongodb` | `mongodb` driver | collections, fields and types inferred from a sample, unique indexes | value lists from the sample | – | – (no SQL) |

Every source has time limits, set per source in `collector.yaml`:

```yaml
sources:
  - id: warehouse
    kind: postgres
    connection: ${WAREHOUSE_URL}
    timeouts: { connectSeconds: 15, querySeconds: 120 }   # the defaults
```

`connectSeconds` (1 to 300) bounds opening a connection, login included; HTTP sources
count it in each request. `querySeconds` (1 to 3600) bounds one statement or API request:
on the server where the source supports it (`statement_timeout`, `MAX_EXECUTION_TIME`,
`maxTimeMS`, `max_execution_time`), with a client-side guard a few seconds later. A source
that stops answering fails its snapshot or task with error class `timeout`; the other
sources, the task loop and the heartbeat carry on, and the heartbeat reports the failed
source with its class (`auth`, `permission`, `timeout`, `network` or `other`).

Statement texts from query history stay in memory: only table, column and function
names with counts are kept, never literals. `collector test` reports what each source
can do with the grants it has and prints a script for the rest.

**MySQL and TLS.** The connection URI's `ssl` parameter sets the encryption:
`?ssl=true` requires TLS and verifies the server's certificate (use it in production);
without it the connector uses TLS whenever the server offers it, without verifying the
certificate, as MySQL's own clients do, and connects in plain only when the server has
no TLS at all; `?ssl=false` never uses TLS. A login with `caching_sha2_password` (the
MySQL 8 default) or `sha256_password` over a connection without TLS needs the server's
RSA key, and fetching that key over plain TCP lets anyone on the path substitute their
own and recover the password. The connector therefore refuses it (error class `auth`)
unless the source sets `allowPublicKeyRetrieval: true`, which only this source option
can do (the URI parameter is rejected):

```yaml
sources:
  - id: shop
    kind: mysql
    connection: ${SHOP_MYSQL_URL}        # mysql://user:pass@host:3306/?ssl=true
    allowPublicKeyRetrieval: false       # the default; true only for a server without TLS on a trusted network
```

`collector test` prints a warning when the connection is not encrypted, when TLS is
not verified, or when the key is fetched without TLS.

How each was tested: MySQL 8.4, SQL Server 2022, ClickHouse 26.11 and MongoDB 8.3
against real servers in containers; Postgres against a real server; Redshift against Postgres with
stand-ins for its system views; Snowflake, BigQuery and Databricks against simulated
APIs. Before relying on the last four in production, run `collector test` and a dry run
against a real account.

Snowflake and BigQuery take an optional `baseUrl` that replaces the vendor's API
origin (`https://<account>.snowflakecomputing.com`, `https://bigquery.googleapis.com`),
for proxies, private endpoints and testing. Credentials go to that origin, so it must
be `https://`; plain `http://` is accepted only on `127.0.0.1` or `localhost`, as for
Databricks and ClickHouse.

## SQL Server

One source reads one database of SQL Server 2016 or later, Azure SQL Database, Azure SQL
Managed Instance or a Microsoft Fabric SQL endpoint (all speak TDS). Namespaces are
`[database, schema]`.

```yaml
sources:
  - id: dw
    kind: sqlserver
    host: sql.internal.example        # or <server>.database.windows.net
    port: 1433                        # the default
    database: AdventureWorksDW
    auth: { type: sql, user: ${MSSQL_USER}, password: ${MSSQL_PASSWORD} }
    # auth: { type: entraServicePrincipal, tenantId: ..., clientId: ..., clientSecret: ${ENTRA_SECRET} }
    # auth: { type: entraToken, token: ${ENTRA_ACCESS_TOKEN} }
    encrypt: true                     # the default: TLS for the whole connection
    trustServerCertificate: false     # the default: the server certificate is verified
    powerbi: { modelPath: /srv/pbi/Sales.SemanticModel }   # optional, see Semantic models
```

`collector test` warns when `encrypt` is off or the certificate is not verified, and prints a
grants script: `VIEW DEFINITION` on a schema shows its tables, columns, keys and
descriptions without reading rows; `VIEW DATABASE PERFORMANCE STATE` (`VIEW DATABASE STATE`
before SQL Server 2022) reads Query Store for usage, which must be on for the database;
`SELECT` adds scan mode and join evidence. SQL validation compiles one `SELECT` under
`SET SHOWPLAN_XML ON`, which returns the plan without running the statement, so it needs
`SHOWPLAN`; SQL Server still checks `SELECT` on the tables the statement names. Anything
but a single `SELECT` (or `WITH ... SELECT`) is refused before it reaches the server.

Statistics come from the histograms SQL Server keeps (`sys.dm_db_stats_histogram`), which
need `SELECT` on the column; without it catalog mode sends no estimates and reads no
values. Scan mode reads whole tables up to 200,000 rows, and a page sample
(`TABLESAMPLE SYSTEM ... REPEATABLE`) of about 100,000 rows above that.

Tested against SQL Server 2022 in a container, with SQL logins. Entra ID sign-in, Azure SQL
and Fabric endpoints use the same driver and queries but have not been tested against a
real account: run `collector test` and a dry run first.

## Databricks

The collector talks to one SQL warehouse over the SQL Statement Execution API
(HTTPS, no driver), as a service principal (OAuth machine to machine) or with a
personal access token. Secrets come from the environment.

```yaml
sources:
  - id: lakehouse
    kind: databricks
    host: https://dbc-1234abcd-5678.cloud.databricks.com
    warehouseId: 1234567890abcdef
    auth: { type: oauth, clientId: ${DATABRICKS_CLIENT_ID}, clientSecret: ${DATABRICKS_CLIENT_SECRET} }
    include: [main.sales, main.finance]   # catalog or catalog.schema
    sampleRows: 100000                    # scan mode: rows sampled per table
    publish:                              # optional: write certified metrics back
      metricViews: { catalog: main, schema: certified_metrics }
```

What it reads:

- Unity Catalog `system.information_schema`: schemas, tables, columns with full
  types and comments, primary, unique and foreign key constraints (informational in
  Unity Catalog, but what the owners declared).
- Statistics: an exact `count(*)` per table, and null, distinct, length, range and
  value lists from a `TABLESAMPLE` of `sampleRows`, only when the policy allows
  scanning. Unity Catalog has no column statistics in its information schema.
- Lineage from `system.access.table_lineage` and usage from `system.query.history`
  (last 30 days), when granted. Statement texts stay in memory; only table, column
  and function names with counts are kept, never literals.
- Metric views: their YAML definitions, imported like any other semantic model.
- Validation runs `EXPLAIN EXTENDED`, which analyses a statement without running it.

Publishing (optional, off unless `publish.metricViews` is set): certified metrics
come back from the server as metric view YAML, one view per source table, and the
collector runs `CREATE OR REPLACE VIEW … WITH METRICS LANGUAGE YAML` in that one
schema only. The server picks the view names; the target catalog and schema come
from this file. Every view it writes carries `[managed by metric export]` in its
comment, and a view without that marker is never replaced. The principal needs
`CREATE TABLE` on the target schema and `SELECT` on the source tables.

`collector test` lists the grants it is missing and prints a script to add them.
Tested against a simulated Statement Execution API, not yet a real workspace.

## OAuth sign-in for API sources

For an API that uses OAuth, create an OAuth app at the provider (read-only scopes)
with the redirect URL `http://127.0.0.1:8765/callback`, and give the collector its
client:

```yaml
sources:
  - id: crm
    kind: api
    connector: hubspot
    auth: { type: oauth2, clientId: ${CRM_CLIENT_ID}, clientSecret: ${CRM_CLIENT_SECRET} }   # redirectPort: 8765
```

A built-in connector can read another host than the vendor's, for a vendor sandbox,
a proxy, or a local stand-in, with `baseUrl` (it replaces the connector's base URL;
private hosts also need `allowPrivateHosts: true`):

```yaml
sources:
  - id: billing
    kind: api
    connector: stripe
    baseUrl: http://127.0.0.1:4020/stripe
    auth: { type: bearer, token: ${STRIPE_TEST_KEY} }
    allowPrivateHosts: true
```

Then sign in once with `collector auth crm`. It prints the provider's sign-in URL
(and opens it when a browser is available), waits for the redirect on 127.0.0.1,
checks the state and PKCE verifier, and keeps the tokens in
`<state dir>/credentials/crm.json` (mode 0600). Reads refresh the access token
through the same app and save the new one; nothing passes through the server. On a
machine without a browser, open the printed URL elsewhere and forward the port
(`ssh -L 8765:127.0.0.1:8765`), or run the container with `--network host`.

## Semantic models

A database source can name the semantic models built on it. The collector reads them
from disk, next to the database, and sends their structure: measures as SQL on one
table (they arrive as draft definitions for review) and declared joins (they arrive
as join suggestions).

```yaml
sources:
  - id: warehouse
    kind: postgres
    connection: ${WAREHOUSE_URL}
    dbt: { manifestPath: /srv/dbt/target/manifest.json, savedQueriesDir: /srv/sql }
    lookml: { projectDir: /srv/looker }            # *.lkml: views, measures, explores
    cube: { modelDir: /srv/cube/model }            # YAML and JS cubes
    powerbi: { modelPath: /srv/pbi/Sales.SemanticModel }  # TMDL folder or model.bim
    metricViews: { dir: /srv/repo/metric_views }   # Databricks metric view YAML files
```

What is translated:

- LookML: `sum`, `count`, `count_distinct`, `average`, `min`, `max`, `median` and
  `number` measures over one view, with `filters` in Looker's filter syntax; explore
  joins from `sql_on` equalities or `foreign_key`. Hidden measures are skipped.
- Cube: the same aggregates plus `filters` and `number` measures; joins from
  `{CUBE}.a = {other}.b` conditions. JS model files run in an empty sandbox where
  every free name renders as a template reference; they cannot reach the host.
- Power BI: tables map to warehouse tables through their Power Query navigation step
  (SQL Server, Postgres, Snowflake, BigQuery, Databricks); DAX `SUM`, `AVERAGE`,
  `MIN`, `MAX`, `COUNT`, `DISTINCTCOUNT`, `MEDIAN`, `COUNTROWS`, `SUMX`-style
  iterators over row arithmetic, `CALCULATE` with column filters, `DIVIDE` and
  references to other measures of the same table; active many-to-one relationships.

- Databricks metric views: each measure becomes `SELECT <expr> FROM <source>` with
  the view's `filter`; `MEASURE()` references are inlined, a whole-measure
  `FILTER (WHERE ...)` becomes the `WHERE` clause, and measures over joined columns
  keep the join. Joins become join hints. Views whose source is a SQL query are
  skipped.

Measures that reach another table, a derived table, or a construct outside this list
are skipped, and the collector logs how many.

## Development

Node 22.18 or later (TypeScript runs through Node's type stripping), pnpm 10, Docker
for integration tests.

```sh
pnpm check        # brand guard, typecheck, unit and integration tests
```

The pipeline conformance suite is in `fixtures/pipelines` (see
[docs/pipelines.md](docs/pipelines.md#conformance-suite)).

The demo warehouse in `fixtures/demo-warehouse` is synthetic: `day1.sql`, `day2.sql`,
a dbt manifest, a saved query, a sample prompt file, and small LookML, Cube and Power
BI models over the same tables.

## Licence

Apache-2.0. Contributions are accepted under the Developer Certificate of Origin, see
[CONTRIBUTING.md](CONTRIBUTING.md).
