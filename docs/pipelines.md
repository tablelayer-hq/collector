# Metric pipelines

A metric pipeline is a JSON document (`ctx.pipeline/1`) that says, step by step, what
to fetch and from where, how to normalise, filter, join and group it, what to report,
and which guards must pass before the number can be trusted. The collector runs it
next to your sources in an in-memory DuckDB database, one per run. The document holds
no credentials and no data.

A run produces two separate things:

| | Holds | Where it may go |
| --- | --- | --- |
| **Result** (`ctx.pipeline-result/1`) | the reported table: metric values | only to the result destinations configured on this collector (see [Result destinations](#result-destinations)). Never to the control plane |
| **Ledger** (`ctx.pipeline-run/1`) | row counts, guard outcomes, the resolved time window, the pipeline's hash | anywhere tasks go, including the control plane |

The two are different types. The ledger's schema is strict: every key comes from a
fixed vocabulary, and every value is a count, a ratio, a boolean, an enum or a message
built from a fixed template with guard names and numbers. The transport refuses any
request body that carries a result (`ctx.pipeline-result/1`) to a host outside the local
destinations, and it refuses a pipeline task result that is not a valid ledger. Tests
plant canary values in source rows and check that none of them reaches a ledger, a task
result, a log line, the egress log or a request to the control plane.

## Run one

```sh
node packages/collector/src/cli.ts pipeline validate fixtures/pipelines/support-load-by-usage-tier/pipeline.json
node packages/collector/src/cli.ts pipeline explain  <file|slug> [--param window_days=7]
node packages/collector/src/cli.ts pipeline run      <file|slug> -c collector.yaml [--param k=v] [--allow-unsigned] [--json]
```

- `validate` checks the document and prints its id, version, hash and whether it is
  signed.
- `explain` prints the run order, what each step reads and does, its NULL decisions,
  its guards and the resolved windows. It reads no source.
- `run` reads the sources named in the pipeline. Each binding name must be a source id
  in `collector.yaml` of the same kind, and for API sources the same connector. It
  writes the result to the pipeline's destinations and prints a summary like `inspect`
  does: the status, one line per step (rows in → out, what was dropped and why, guard
  outcomes), the failure if any, local diagnostics (such as the values outside a
  domain), then the result table.
- `--json` prints `{"result": {"columns", "rows"} | null, "ledger": {…}}` instead. It
  prints the run even when a guard failed; the result is then `null`.
- Exit codes: `0` ok, `2` invalid or refused pipeline (bad document, signature,
  unknown source or destination), `7` the run failed a guard.

The daemon runs task kind `pipeline.run` (input
`{ "pipeline": <document>, "params": {…}, "allowUnsigned": false }`). It writes the
result to the configured destinations and returns **the ledger only** as the task
result.

```yaml
pipelines:
  dir: ./pipelines          # `pipeline run <slug>` reads <dir>/<slug>.json
  trustedKeys: []           # pinned workspace keys: {kid, publicKey}, or a bare base64 Ed25519 key
  fetchKeys: true           # also fetch the workspace's keys from the control plane (when registered)
  allowUnsigned: false      # unsigned pipelines run only when this is true (runs are `unverified`)
  memoryLimitMb: 2048       # caps each pipeline's limits.maxMemoryMb
  threads: 2
  spill: false              # true: spill to <state>/pipeline-tmp instead of failing over the memory limit
  destinations: {}          # `local` is always there; see "Result destinations"
  writers: {}               # destination kinds turned on: blob, excel, sql, powerbi, fabric, sharepoint (all off)
  licenceTenantId: <guid>   # Microsoft-cloud destinations write into this Entra tenant only
```

## Result destinations

A pipeline names its destinations in `output.destinations`; each name must be set up in
`pipelines.destinations`. Rule R12: results go only to destinations configured in this
install, and Microsoft-cloud destinations only into the licence's tenant. The collector
enforces it in four places:

- **A kind is off until turned on.** A destination of a kind that is not `true` in
  `pipelines.writers` fails the config load. `local` is always on.
- **Hosts.** A writer sends only to the origins its configuration names. Its `fetch`
  refuses any other URL (including a `Location` from a long-running operation) and does
  not follow redirects. A destination on the control plane's host (`server.url`) or the
  product's own domain, or on plain http off loopback, is refused.
- **Tenant.** Before a run reads any source, the collector gets each Microsoft-cloud
  destination's access token and compares its `tid` claim with
  `pipelines.licenceTenantId`. Another tenant, a token without `tid`, or no licence tenant
  at all refuses the run (`destination_tenant_mismatch` as a task error).
- **No values in errors.** Write errors name the destination, the call and the service's
  error code (a SQLSTATE, a SQL Server error number, `accessDenied`), never a request
  body or a database message that could quote a value.

Microsoft-cloud destinations sign in with `auth`: `managedIdentity` (the default;
Container Apps' `IDENTITY_ENDPOINT`, else the VM metadata service; `clientId` picks a
user-assigned identity), `workloadIdentity` (AKS: `AZURE_FEDERATED_TOKEN_FILE`) or
`servicePrincipal` (the customer's app registration with a client secret, from `${VAR}`).
There is no Azure SDK: a small REST client over `fetch`.

| Kind | Writes | Identity and grants |
| --- | --- | --- |
| `local` | `<dir>/<pipeline>/<version>/<run>.json` and `latest.json` (result and ledger), mode 0600 | none |
| `excel` | `<dir>/<slug>/<version>/<run>.xlsx` and `latest.xlsx` | none |
| `blob` | Parquet and/or CSV at `<prefix>/<slug>/<version>/<run>.<ext>` and `latest.<ext>` in a container | Storage Blob Data Contributor on that container only. An account key (`sharedKey`) is accepted for an emulator on loopback only |
| `sql` (`dialect: postgres`) | table `<schema>.pl_<slug>`, view `<schema>.v_<slug>`, a row per run in `<schema>.runs` | a separate write role, never the read source's; `postgresOutputGrants()` |
| `sql` (`dialect: sqlserver` or `fabric`) | the same in SQL Server, Azure SQL, or a Fabric Warehouse | a separate SQL login, or the managed identity as an Entra user (`CREATE USER … FROM EXTERNAL PROVIDER`); `sqlServerOutputGrants()` |
| `powerbi` | a push semantic model `<prefix> <slug>` per pipeline, tables `Result` (replaced each run) and `Runs` (appended) | the app's service principal as Member or Contributor on the workspace, and the tenant setting "Service principals can call Fabric public APIs" for its group. No Entra API permission |
| `fabric` | Parquet to `Files/<folder>/<slug>/<version>/<run>.parquet` through OneLake, then "load table" into Delta table `pl_<slug>` (Overwrite) | Contributor on the workspace; the service principal tenant setting; OneLake access from outside Fabric |
| `sharepoint` | `<folder>/<slug>/<slug>-<run>.xlsx` and `<slug>.xlsx` in one site's library | Graph application permission `Sites.Selected` with a `write` grant on that one site |

The default SQL schema is `<product>_out`, the default Fabric folder `<product>`, and
the default Power BI prefix the product name.

```yaml
pipelines:
  licenceTenantId: 11111111-2222-3333-4444-555555555555
  writers: { blob: true, sql: true, powerbi: true }
  destinations:
    lake:  { kind: blob, accountUrl: https://acct.blob.core.windows.net, container: results, formats: [parquet, csv] }
    wh:    { kind: sql, dialect: postgres, connection: "${RESULTS_PG_URL}" }
    azsql: { kind: sql, dialect: sqlserver, host: srv.database.windows.net, database: app, auth: { type: managedIdentity } }
    bi:    { kind: powerbi, workspaceId: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee,
             auth: { type: servicePrincipal, tenantId: "${AZ_TENANT}", clientId: "${AZ_APP}", clientSecret: "${AZ_SECRET}" } }
```

**Column rules.** Every writer maps the report's DuckDB types the same way
(`packages/pipeline/src/outputs/columns.ts`): integers stay integers (a HUGEINT past 2^53
stays text in Excel and is a decimal(38,0)/numeric in SQL), DECIMAL keeps its precision
and scale (text in Excel past 15 significant digits), dates are dates, timestamps are UTC
(`(UTC)` in the Excel header), JSON is jsonb on Postgres, everything else is text. Report
labels are the Excel header and the Power BI column names. In Excel every string is an
inline string, so a value starting with `=` stays text.

**How each one replaces the last result.**

- SQL: a staging table is filled, then renamed into place in one transaction, after
  taking the view's lock first, so a reader of the view sees the old rows or the new ones,
  never a part, and does not deadlock with the swap. A failed run rolls back and leaves the
  last table. Postgres keeps views the customer built on `v_<slug>` while the columns stay
  the same.
- Fabric: Overwrite is one Delta commit.
- Power BI: the `Result` rows are deleted, then posted in batches of 10,000; a report can
  see a partial table for the length of those calls. Push-model limits apply (75 columns
  per table).
- Blob, Excel and SharePoint write the run's own file first and then replace `latest`.

**Parquet and CSV** come from a second DuckDB session that holds only the final table and
runs no pipeline SQL. It may write into one fresh directory under the state directory
and nothing else, and its configuration is locked.

## The document

The worked example: Intercom conversations that paying Stripe customers opened in the
last 30 days, per usage tier from the product database. It is also the conformance
case `fixtures/pipelines/support-load-by-usage-tier`.

```json
{
  "protocol": "ctx.pipeline/1",
  "id": "pl:support_load_by_usage_tier",
  "version": 1,
  "title": "Support conversations per paying customer, by usage tier",
  "derivedFrom": [
    { "definition": "metric:support_load_per_customer", "version": 1 },
    { "definition": "dimension:usage_tier", "version": 2 },
    { "definition": "filter:paying_customer", "version": 4 }
  ],
  "params": { "window_days": { "type": "integer", "default": 30, "min": 1, "max": 365 } },
  "sources": {
    "stripe": { "kind": "api", "connector": "stripe" },
    "intercom": { "kind": "api", "connector": "intercom" },
    "app_pg": { "kind": "postgres" }
  },
  "steps": [
    { "id": "subs", "op": "fetch", "source": "stripe", "stream": "subscriptions",
      "columns": { "$.customer": { "name": "customer_id", "type": "text" },
                   "$.status": { "name": "status", "type": "text" } },
      "guards": { "completeness": {}, "types": {} } },

    { "id": "paying", "op": "filter", "input": "subs",
      "predicate": { "op": "in", "field": "status", "values": ["active", "past_due"] },
      "nulls": "drop",
      "guards": { "domain": { "expected": ["active", "past_due", "trialing", "canceled", "incomplete", "incomplete_expired", "unpaid", "paused"],
                              "onUnknown": "fail" } } },

    { "id": "customers", "op": "fetch", "source": "stripe", "stream": "customers",
      "columns": { "$.id": { "name": "customer_id", "type": "text" },
                   "$.email": { "name": "email", "type": "text" },
                   "$.metadata.account_id": { "name": "account_id", "type": "text" } },
      "guards": { "unique": { "key": ["customer_id"] }, "completeness": {} } },

    { "id": "paying_customers", "op": "join", "left": "paying", "right": "customers",
      "on": [{ "left": "customer_id", "right": "customer_id" }],
      "type": "inner", "cardinality": "n:1",
      "guards": { "fanout": {}, "matchRate": { "min": 0.99 } } },

    { "id": "paying_norm", "op": "normalize", "input": "paying_customers",
      "ops": [{ "op": "email_canonical", "field": "email", "as": "email_key" }] },

    { "id": "contacts", "op": "fetch", "source": "intercom", "stream": "contacts",
      "columns": { "$.id": { "name": "contact_id", "type": "text" },
                   "$.email": { "name": "email", "type": "text" } } },

    { "id": "contacts_norm", "op": "normalize", "input": "contacts",
      "ops": [{ "op": "email_canonical", "field": "email", "as": "email_key" }] },

    { "id": "convs", "op": "fetch", "source": "intercom", "stream": "conversations",
      "since": { "field": "created_at", "last": { "param": "window_days", "unit": "day" } },
      "columns": { "$.id": { "name": "conversation_id", "type": "text" },
                   "$.contacts.contacts[0].id": { "name": "contact_id", "type": "text" },
                   "$.created_at": { "name": "created_at", "type": "timestamp" } },
      "guards": { "completeness": {}, "unique": { "key": ["conversation_id"] } } },

    { "id": "convs_by_email", "op": "join", "left": "convs", "right": "contacts_norm",
      "on": [{ "left": "contact_id", "right": "contact_id" }],
      "type": "left", "cardinality": "n:1", "keyNulls": "keep",
      "guards": { "fanout": {}, "matchRate": { "min": 0.95 } } },

    { "id": "usage", "op": "query", "source": "app_pg",
      "sql": "SELECT account_id::text AS account_id, sum(events)::bigint AS events_30d FROM usage_daily WHERE day >= current_date - $1::int AND day < current_date GROUP BY account_id",
      "params": [{ "param": "window_days" }],
      "columns": { "account_id": { "type": "text" }, "events_30d": { "type": "bigint" } },
      "guards": { "unique": { "key": ["account_id"] } } },

    { "id": "tiered", "op": "derive", "input": "usage",
      "columns": { "usage_tier": { "case": [
        { "when": { "op": ">=", "field": "events_30d", "value": 100000 }, "then": "high" },
        { "when": { "op": ">=", "field": "events_30d", "value": 1000 }, "then": "medium" } ],
        "else": "low" } } },

    { "id": "cust_tier", "op": "join", "left": "paying_norm", "right": "tiered",
      "on": [{ "left": "account_id", "right": "account_id" }],
      "type": "left", "cardinality": "n:1", "keyNulls": "keep",
      "guards": { "matchRate": { "min": 0.9 }, "keyTypes": {} } },

    { "id": "cust_convs", "op": "join", "left": "cust_tier", "right": "convs_by_email",
      "on": [{ "left": "email_key", "right": "email_key" }],
      "type": "left", "cardinality": "1:n", "keyNulls": "keep" },

    { "id": "by_tier", "op": "aggregate", "input": "cust_convs",
      "groupBy": [{ "field": "usage_tier", "nullAs": "unknown" }],
      "measures": { "customers": { "fn": "count_distinct", "field": "customer_id" },
                    "conversations": { "fn": "count_distinct", "field": "conversation_id" },
                    "per_customer": { "fn": "ratio", "num": "conversations", "den": "customers" } },
      "guards": { "totalsMatch": { "measures": ["customers"] } } },

    { "id": "report", "op": "report", "input": "by_tier",
      "columns": ["usage_tier", "customers", "conversations", "per_customer"],
      "sort": [{ "field": "usage_tier" }], "guards": { "nonEmpty": {} } }
  ],
  "output": { "step": "report", "destinations": ["local"] }
}
```

| Field | Meaning |
| --- | --- |
| `protocol` | `ctx.pipeline/1` |
| `id`, `version` | `pl:<slug>` and a positive integer. Versions are immutable |
| `derivedFrom` | the certified definitions (and their versions) it was compiled from |
| `params` | `integer`, `number`, `text`, `boolean`, `date` or `timestamp`, with `default` (`"now"` for timestamps and dates), `min`, `max` |
| `sources` | binding name → `{kind: "api", connector}`, `{kind: "postgres"}` or `{kind: "mongodb"}`. No credentials |
| `steps` | the steps below. Order is the data flow; the runner orders them by their inputs |
| `output` | the `report` step and the names of its result destinations |
| `guards` | `defaults.severity` (`fail` or `warn`) for guards that do not set one; `rowConservation` |
| `limits` | `maxRowsPerStep`, `maxMemoryMb`, `maxSeconds`. Going over fails the run |
| `hash`, `signature` | see "Hash and signature" |

### Steps

| op | Required | Optional | Guards |
| --- | --- | --- | --- |
| `fetch` | `source`, `stream` (a connector stream), `columns` (JSON path → `{name, type}`) | `since` (window), `where` (predicate), `deleted` (`drop`, the default, or `keep` as `_deleted`) | `completeness`, `unique` (`key`), `types` |
| `query` | `source`, `columns` (name → `{type}`); Postgres: `sql` (one read-only `SELECT`, `$n` params); MongoDB: `collection`, `pipeline` (`database` optional) | `params` (values or `{param}`) | `unique`, `types` |
| `normalize` | `input`, `ops[]`: `lower`, `trim`, `nfkc`, `email_canonical` (NFKC, trim, lower case; empty is NULL), `cast` (`to`), `minor_to_major` (`currencyField`; zero- and three-decimal currencies handled), `tz` (`timezone`) — each with an optional `as` | | `types`, `changed` |
| `filter` | `input`, `predicate` | `nulls`: `keep`, `drop` or `error`, **required** when the predicate compares a field | `domain` (`expected`, `field`, `onUnknown`, `onUnused`), `dropRate` (`max`) |
| `join` | `left`, `right`, `on[]` (`{left, right}`), `type` (`inner`, `left`, `full`, `anti`, `semi`), `cardinality` (`1:1`, `n:1`, `1:n`, `n:m`) | `keyNulls`: `keep` (left, full, anti), `drop` or `error` | `matchRate` (`min`), `fanout`, `keyTypes` |
| `aggregate` | `input`, `groupBy[]` (`{field, nullAs?}`), `measures` (name → `count`, `count_distinct`, `sum`, `avg`, `min`, `max` over a `field`, or `ratio` of two measures) | `having` | `nullMeasures` (`maxShare`), `singleCurrency` (`currencyField`), `totalsMatch` (`measures`) |
| `derive` | `input`, `columns` (name → value expression) | | `divByZero`, `types` |
| `union` | `inputs[]` | `distinct` | `schemaMatch` |
| `sql` | `inputs[]`, `sql` (DuckDB, one `SELECT`, inputs by step id) | | none: the step is **opaque** |
| `report` | `input`, `columns` | `sort`, `format` (`table`, `series`, `single`), `labels` | `nonEmpty`, `expect` (`rules[]`: `field`, `min`, `max`, `notNull`) |

Column types: `text`, `integer`, `bigint`, `double`, `decimal`, `boolean`, `date`,
`timestamp` (UTC; Unix seconds, Unix milliseconds and ISO strings with a zone are
read), `json` (kept as text).

When a join's right side has a column with the same name as a left column, the right
key with the same name as its left key is left out (it is the same value). Any other
clash is renamed `<right step>_<column>`.

### Expressions

Predicates use the tree of `check.sample`, with SQL three-valued logic:

- `{op: "and" | "or", args}`, `{op: "not", arg}`;
- `{op: "=" | "<>" | "<" | "<=" | ">" | ">=", field, value}`, where `value` may be a
  `{param}`;
- `{op: "in" | "not_in", field, values}`;
- `{op: "in" | "not_in", field, from: {step, field}}`: membership in another step's
  column;
- `{op: "is_null" | "not_null", field}`;
- `{op: "like" | "not_like" | "ilike" | "not_ilike", field, pattern}`;
- `{op: "between", field, low, high}`.

`derive` values: `{field}`, `{value}`, `{param}`,
`{case: [{when, then}], else}`, `{arith: "+" | "-" | "*" | "/", left, right}`
(division by zero gives NULL and is counted), `{coalesce: […]}`,
`{cast: …, to}` (failed casts are counted). A `case` whose `when` is NULL falls through
to the next branch, as in SQL.

## Where SQL loses rows, and the guard for each

Every step's ledger satisfies `rows_in + Σ added = rows_out + Σ dropped`. Each term is
measured by its own counting query, not by subtraction. Joins also check that every
left row is in the output or dropped for a counted reason. Aggregates check that the
rows grouped add up to the rows in. When the check fails, the run fails
(`rowConservation`, severity `guards.rowConservation`).

| Risk | What plain SQL does | What the runner does | Conformance case |
| --- | --- | --- | --- |
| `NOT IN` list with NULLs | `x NOT IN (1, 2)` drops the rows where `x` is NULL, silently | `nulls` is required; those rows are kept, dropped as `null_predicate`, or fail the run | `not-in-null-list` |
| `NOT IN` subquery with NULLs | `x NOT IN (SELECT y …)` returns **no rows** when any `y` is NULL | `not_in` over another step compiles to an anti-join (`NOT EXISTS`); NULLs in the list are ignored and counted (`list_nulls_ignored`). `NOT IN (SELECT …)` in raw SQL is refused | `not-in-null-subquery`, `not-in-subquery-sql` |
| Unknown categories | `status IN ('active', 'trialing')` drops `past_due` | `domain` reads the input's value counts first; values outside the declared domain fail the run (or warn). The values themselves stay in the local diagnostics | `unknown-category` |
| Filter values that never match | `'Active'` vs `'active'` | `domain` counts filter values with zero rows (`unused_filter_values`); a warning by default | `unused-filter-value` |
| Join misses | `'ABC@x.com '` vs `'abc@x.com'`, `"123"` vs `123` | unmatched left rows are counted by reason: `null_key`, `no_match`, `type_mismatch_suspected` (would match after trim, case or cast); `matchRate`, `keyTypes`. Keys of different types are compared as text instead of erroring | `join-key-format` |
| Join fan-out | duplicate keys on the "one" side multiply rows and inflate sums | `fanout` checks the side the cardinality declares unique, before the join; rows added by fan-out are counted (`added.fanout`) | `join-fanout` |
| Silent casts to NULL | `TRY_CAST('n/a' AS INT)` is NULL and a later step drops it | every failed cast is counted (`failed_casts`); a declared `types` guard fails the run | `failed-cast` |
| Truncated fetch | a rate limit or page cap stops the read early | a fetch must read to the last page. A stop fails the run whatever the severity; there is no partial result | `truncated-fetch` |
| Time windows | inclusive ends, local time, created vs updated | `since` is half-open `[from, to)`, `to` defaults to the start of the current day or hour in the window's zone (`UTC` or a fixed offset). Bounds are resolved before any read and recorded in the ledger. Rows outside are `out_of_window`, rows with no timestamp `null_window_field`. Stripe's list endpoints filter by `created` only, so Stripe windows are by creation date | `time-window` |
| Aggregate NULLs | `SUM` and `AVG` skip NULLs | `null_<measure>` counts per measure; `nullMeasures.maxShare` warns or fails | `aggregate-nulls` |
| Mixed currencies | summing amounts across currencies; JPY has no minor unit | `minor_to_major` converts by currency; `singleCurrency` fails a group that mixes currencies | `mixed-currencies` |
| Deleted or merged records | deleted customers and merged contacts counted as live | records the stream marks deleted are dropped and counted (`deleted`); `unique` checks the declared key | `deleted-records` |

Opaque `sql` steps are counted (rows in, rows out) but not proved:
`conservation: "unverifiable"`, and the run is `unverified`.

## The ledger

An excerpt of the worked example's ledger (five of its 15 steps):

```json
{
  "schema": "ctx.pipeline-run/1",
  "run": "plr_mxomgjrrea97ccd0df295ac9",
  "pipeline": "pl:support_load_by_usage_tier@1",
  "pipelineHash": "sha256:51bb5eaafd53d236cc89f359d253844867f4e3f19545de1822541e504e9b97ad",
  "executor": "verified-runner",
  "signed": true,
  "status": "ok",
  "startedAt": "2026-12-15T09:00:00.000Z",
  "finishedAt": "2026-12-15T09:00:02.140Z",
  "window": {
    "from": "2026-11-15T00:00:00.000Z",
    "to": "2026-12-15T00:00:00.000Z"
  },
  "warnings": 0,
  "steps": {
    "paying": {
      "op": "filter",
      "rows_in": 40,
      "rows_out": 28,
      "dropped": {
        "predicate_false": 12
      },
      "counts": {
        "domain_values": 5,
        "unknown_values": 0,
        "unknown_value_rows": 0,
        "unused_filter_values": 0,
        "null_value_rows": 0,
        "expected_absent": 3
      },
      "conservation": "holds",
      "guards": {
        "domain": "pass"
      },
      "ms": 5
    },
    "convs": {
      "op": "fetch",
      "rows_in": 71,
      "rows_out": 69,
      "dropped": {
        "out_of_window": 2
      },
      "counts": {
        "pages": 3,
        "failed_casts": 0,
        "duplicate_keys": 0,
        "duplicate_rows": 0
      },
      "complete": true,
      "conservation": "holds",
      "window": {
        "from": "2026-11-15T00:00:00.000Z",
        "to": "2026-12-15T00:00:00.000Z"
      },
      "guards": {
        "completeness": "pass",
        "types": "pass",
        "unique": "pass"
      },
      "ms": 8
    },
    "convs_by_email": {
      "op": "join",
      "rows_in": 69,
      "rows_out": 69,
      "counts": {
        "key_type_mismatches": 0,
        "duplicate_keys_right": 0,
        "right_rows": 40,
        "matched": 68,
        "unmatched_null_key": 1,
        "unmatched_no_match": 0,
        "unmatched_type_mismatch_suspected": 0
      },
      "ratios": {
        "match_rate": 0.985507
      },
      "conservation": "holds",
      "guards": {
        "fanout": "pass",
        "matchRate": "pass"
      },
      "ms": 8
    },
    "cust_tier": {
      "op": "join",
      "rows_in": 28,
      "rows_out": 28,
      "counts": {
        "key_type_mismatches": 0,
        "duplicate_keys_right": 0,
        "right_rows": 36,
        "matched": 27,
        "unmatched_null_key": 0,
        "unmatched_no_match": 1,
        "unmatched_type_mismatch_suspected": 0
      },
      "ratios": {
        "match_rate": 0.964286
      },
      "conservation": "holds",
      "guards": {
        "keyTypes": "pass",
        "fanout": "pass",
        "matchRate": "pass"
      },
      "ms": 7
    },
    "by_tier": {
      "op": "aggregate",
      "rows_in": 49,
      "rows_out": 4,
      "counts": {
        "groups": 4,
        "null_customers": 0,
        "null_conversations": 0,
        "totals_mismatched": 0,
        "div_by_zero": 0
      },
      "conservation": "holds",
      "guards": {
        "totalsMatch": "pass"
      },
      "ms": 8
    }
  },
  "result": {
    "rows": 4,
    "columns": 4
  }
}
```

Step `counts` hold the step's measurements: `pages`, `matched`,
`unmatched_null_key`, `groups`, `failed_casts`, `unknown_values`, and so on. Guards
report `pass`, `warn` or `fail` under `guards`. `warning` and `failure.message` are
fixed templates.

Statuses:

| Status | When |
| --- | --- |
| `ok` | signed, every guard passed |
| `ok_with_warnings` | signed, some guards warned |
| `unverified` | the pipeline was unsigned (`--allow-unsigned`) or has an opaque step |
| `failed` | a guard with severity `fail` failed, a source or step errored, or a limit was hit. `failure` names the step, the guard and a code. There is no result |

## Hash and signature

`hash` is `sha256:` followed by the hex SHA-256 of the RFC 8785 (JCS) canonical form
of the document parsed by the `ctx.pipeline/1` schema (so with its defaults applied),
without its `hash` and `signature` fields (`computePipelineHash` in `@ctx/protocol`;
golden vector in `fixtures/pipelines/hash-vector.json`). A document with or without its
defaults written out has one hash. Every ledger
carries it as `pipelineHash`, so the control plane can tell which stored version a run
belongs to. A document whose stated `hash` does not match its content is refused,
signed or not.

`signature` is `ed25519:` followed by the base64 Ed25519 signature over the bytes
`ctx.pipeline.v1\n` + `hash`, by a workspace key (`signPipeline` and `verifyPipeline` in
`@ctx/protocol`). `kid` names the key; the control plane always sets it (`pk_` and 16
hex digits of the SHA-256 of the public key). Like `hash` and `signature`, `kid` is not
part of the hash.

The collector's keys:

- **Fetched:** a registered collector gets the workspace's keys from
  `GET /v1/collector/pipeline-keys` (its own signed requests, logged like every other)
  and caches them in `<state>/pipeline-keys.json` for an hour. The response is
  `{"keys": [{"kid", "publicKey", "status", "createdAt"}]}`, with the public key as
  base64 of the raw 32 bytes (JSON Schema in
  `packages/protocol/schemas/pipeline-keys.schema.json`).
- **Pinned:** `pipelines.trustedKeys` in collector.yaml (`{kid, publicKey}`, or a bare
  key that matches any kid) for offline tenant installs; `pipelines.fetchKeys: false`
  stops fetching.
- **Rotation:** one key is `active`. Rotation adds a new active key and marks the old
  one `retired`; retired keys still verify what they signed. A pipeline whose `kid` the
  cache does not know makes the collector fetch the list once more, then refuse it
  (`unknown_kid`). A `revoked` key verifies nothing (`key_revoked`).
- **Unsigned:** an unsigned pipeline is refused (`unsigned`) unless
  `pipelines.allowUnsigned: true` is set. The daemon also needs the task to say
  `allowUnsigned: true`; the CLI's `--allow-unsigned` allows it for one run. Such runs
  are `signed: false` and `unverified`. A signed run that verifies is `signed: true`.
- **Tampering:** a changed document no longer matches its `hash`
  (`content_hash_mismatch`); a recomputed hash fails the signature
  (`signature_invalid`).

## The engine

- One in-memory DuckDB (`@duckdb/node-api`) per run.
- Locked before any data goes in: `enable_external_access=false` (no files, no URLs,
  no `COPY`, `ATTACH` or `EXPORT`), extension install and autoload off,
  `memory_limit` and `threads` from the config, `TimeZone=UTC`, then
  `lock_configuration=true` (no `SET` afterwards).
- Spilling is off by default: a query over the memory limit fails the run with
  `memory_limit`. With `spill: true` it spills to a per-run directory under
  `<state>/pipeline-tmp`, deleted afterwards.
- Only the runner puts data in, through the appender. Opaque `sql` steps must be one
  `SELECT` that reads only their declared inputs; `read_csv`, `INSTALL`, `COPY` and
  the like are refused before they run.
- Source access goes through the collector's own connectors:
  - API streams through the connector-kit runtime (auth, paging, rate limits, egress
    checks), read to the last page;
  - Postgres queries in a read-only transaction with the source's statement timeout,
    over the extended protocol (one statement), capped one row above
    `maxRowsPerStep`;
  - MongoDB aggregations with `maxTimeMS`, refusing `$out`, `$merge`, `$function`,
    `$accumulator` and `$where`.

## Conformance suite

`fixtures/pipelines/<case>/` holds, for each case:

- `pipeline.json`;
- `inputs.json`: recorded API pages per `<source>.<stream>`, with `complete: false`
  for a read that stops early and `deleted` naming a deleted-flag field, and the rows
  of each query step per `<source>.<step id>`;
- `case.json`: the run's `now`, `params`, and whether to sign the pipeline with the
  test-only key in `fixture-key.json`;
- `expected.json`: the ledger without `run`, `startedAt`, `finishedAt`, `collector`
  and per-step `ms`, plus the result's columns and rows.

An executor conforms when it produces the same `expected.json` for every case.
`node packages/pipeline/scripts/conformance.ts` checks this runner
(`--update` rewrites the expected files; review the diff).

## Not yet

- `where` and `since` are applied after the read, not pushed down to the API, so a
  windowed fetch reads the whole stream.
- Windows take `UTC` or a fixed offset, not IANA zone names (`tz` in `normalize` takes
  IANA names).
- Result destinations are tested against Azurite, Postgres and SQL Server containers and
  against fakes of the Power BI, Fabric, OneLake and Graph APIs, not yet against a real
  Azure, Power BI, Fabric or SharePoint tenant. A Fabric Warehouse (`dialect: fabric`) is
  untested; its `sp_rename` and DDL-in-transaction support is assumed.
- Unsigned runs are fine for development. In production the control plane signs
  pipelines compiled from certified definitions and always sets `kid`.
