# Changelog

## 0.1.0 (unreleased)

- API sources take an optional `baseUrl` that points a built-in connector at another host (a sandbox, a proxy or a local stand-in).
- A provider field named `external_id` is kept as `source_external_id` instead of being overwritten by the record id (Zendesk organizations, users and tickets).
- Initial collector: Postgres catalog and scan profiling, dbt artifacts, recorded Snowflake and BigQuery fixtures, signed multi-part snapshots, dry run, egress log, join evidence and SQL validation tasks.
