# Changelog

## 0.1.0 (unreleased)

- Egress checks block NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), site-local and every IPv6 spelling of a private IPv4 address. New `egressLookup(policy)` vets the addresses a socket connects to, so a name cannot re-resolve to a private address after the check (DNS rebinding).
- Follow-up: the connector runtime (`runtime/http.ts`) still checks egress only before each request; pinning its sockets with `egressLookup` needs an undici dispatcher in connector-kit.
- Fix: a namespace made of one segment named `_` got the same key as the empty namespace (`ds:wh/_/x`); it is now encoded as `%5F` (`ds:wh/%5F/x`). Every other key keeps its bytes.
- Sources take `timeouts: { connectSeconds, querySeconds }` (defaults 15 and 120). Every wire and HTTP connector applies them: a connect timeout, the server-side statement limit where the source has one (Postgres and Redshift `statement_timeout`, MySQL `MAX_EXECUTION_TIME`, MongoDB `maxTimeMS`, ClickHouse `max_execution_time`) and a client-side guard just past it. Fix: a source that stopped answering held `run`, `run --once` and tasks indefinitely; the call now fails with error class `timeout`.
- A failing source no longer fails the round: `run` and `snapshot` report it (`<source>: snapshot failed (<class>)`), still snapshot the other sources, poll tasks and send the heartbeat with the source's status and error class, then exit with the source code (4) when it was `--once` or `snapshot`. A task on a stalled source returns a `timeout` error, and closing a connector gives up after 5 s.
- Fix: a refused login is reported as `auth` by `collector test` and the heartbeat for Postgres and Redshift (SQLSTATE 28P01, 28000), MySQL (1045, 1044, 1698) and MongoDB (code 18, AuthenticationFailed), separate from a missing privilege (`permission`). An unreachable host is `network`.
- The egress log now lists source origins: one `source` entry with host and port (never a path, query or credentials) each time the collector connects to a warehouse or database source.
- Snowflake and BigQuery sources take an optional `baseUrl` for proxies, private endpoints and testing; it must be https, except on 127.0.0.1 or localhost.
- API sources take an optional `baseUrl` that points a built-in connector at another host (a sandbox, a proxy or a local stand-in).
- A provider field named `external_id` is kept as `source_external_id` instead of being overwritten by the record id (Zendesk organizations, users and tickets).
- Initial collector: Postgres catalog and scan profiling, dbt artifacts, recorded Snowflake and BigQuery fixtures, signed multi-part snapshots, dry run, egress log, join evidence and SQL validation tasks.
