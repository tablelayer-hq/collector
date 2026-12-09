# Upstream

Vendored from the upstream connectors repository at commit `ffb513f`
(version 0.3.0), Apache-2.0.

Taken: `src/spec.ts`, `src/types.ts`, `src/runtime/`, `src/connectors/`,
`src/catalog.ts`, `src/openapi.ts`, `src/logos.ts`, `src/testing/`, `logos/`,
the logo build script, and the tests for those files.

Left out: PII tooling, push templates and the on-prem sync agent with its
database drivers (the collector's own connectors replace it).

Local changes: Zod 4 (string keys on records, `prefault` for object defaults,
no method default inside incremental request overrides), strict TypeScript
settings, `.ts` import extensions, NetSuite paging columns renamed to
`sync_id` and `sync_modified_at`, a neutral User-Agent, and collision-safe
property names in `mapRecord`: one `propertyNamer` per read gives each source
path one name for the whole read (a later path wanting a taken name gets a
suffix hashed from the path), keys without ASCII letters or digits are hashed,
and `rename` and `omit` also take the exact source key. Two auth types
were added: `oauth2ClientCredentials` (the runtime fetches and renews the token
from `tokenUrl`) and `session` (a login request whose cookies go on every
request, renewed before `ttlSeconds` and after a 401). Claims are not yet
persisted: fine while the collector takes full reads and handles no webhooks;
store them per stream before either changes (see `PropertyNamer`).

To carry a fix over, diff the taken paths between `ffb513f` and the newer
upstream commit, apply, and update the commit above.
