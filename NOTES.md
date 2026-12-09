# NOTES

Choices made where the design was silent, deviations, and stubs. Questions that need
a maintainer answer are marked **OPEN**.

## Toolchain

- Node ≥ 22.18 runs TypeScript directly through type stripping; packages export
  `src/*.ts` with no build step. TypeScript 7.0.2 (`tsc`) only typechecks
  (`erasableSyntaxOnly`). Single-file bundles for release are deferred to the first
  release.
- Pinned: zod 4.6.7, vitest 5.1.2, fast-check 4.11.0, pg 8.23.1, yaml 2.9.1,
  commander 15.1.0, testcontainers 12.2.2. JCS and Ed25519 use Node built-ins
  (no dependency); zstd uses `node:zlib`.

## Protocol

- **Namespaces are arrays of segments on the wire**, not dotted strings, and datasets
  carry `namespace` + `name` instead of an `fqn`. Dotted strings are ambiguous when an
  identifier contains a dot. Keys still use the percent-encoded dotted form.
- Lineage, usage and artifacts ride on part 0 only.
- Signatures use domain-separation prefixes (`ctx.manifest.v1`, `ctx.request.v1`,
  `ctx.task-result.v1`).
- Policy rules accept an optional `class` override, added to the `PolicyRule` schema.

## Connectors

- dbt is an enrichment of a warehouse source (`sources[].dbt`), not a separate
  source, so its lineage and artifacts reference datasets of that warehouse.
  Saved queries are read from `dbt.savedQueriesDir` until BI connectors exist.
- Postgres usage comes from `pg_stat_statements` when installed (normalised texts,
  no literals), parsed with regexes; best effort. The demo image does not preload it.
- Postgres scan mode computes exact aggregates; `TABLESAMPLE` for large tables is not
  implemented yet.
- Snowflake and BigQuery: recorded synthetic fixtures behind the same interface
  Live drivers not added.
- `validate.sql` field references come from `EXPLAIN (VERBOSE)` output columns; best
  effort.

## Collector

- `profile.dataset` tasks are not implemented (returns `unsupported`).
- Certificate pinning (`pinSpki`) is parsed but not enforced yet.
- Egress log rotation is not implemented.
- Release packaging (single-file bundle, image, Helm chart, npm names from the brand
  manifest) waits for the first release; nothing is published.

## OPEN

- **OPEN (legal):** the copyright holder named in `NOTICE` and the DCO contact
  address.
