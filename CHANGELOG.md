# Changelog

## 0.1.0 (unreleased)

- Egress checks block NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), site-local and every IPv6 spelling of a private IPv4 address. New `egressLookup(policy)` vets the addresses a socket connects to, so a name cannot re-resolve to a private address after the check (DNS rebinding).
- Follow-up: the connector runtime (`runtime/http.ts`) still checks egress only before each request; pinning its sockets with `egressLookup` needs an undici dispatcher in connector-kit.
- API sources take an optional `baseUrl` that points a built-in connector at another host (a sandbox, a proxy or a local stand-in).
- A provider field named `external_id` is kept as `source_external_id` instead of being overwritten by the record id (Zendesk organizations, users and tickets).
- Initial collector: Postgres catalog and scan profiling, dbt artifacts, recorded Snowflake and BigQuery fixtures, signed multi-part snapshots, dry run, egress log, join evidence and SQL validation tasks.
