# Wire-protocol fixtures

One directory per protocol version (`PROTOCOL_VERSION` in `src/schemas.ts`). Each holds
what a collector of that version sends and what it must get back: natural keys, JCS
canonical forms, a signed manifest and its zstd part, a signed request and task
result, look-alikes that must be rejected, and the problem+json error bodies.

- A released version's directory is never edited. The collector tests and the control
  plane verify every directory, so a server change that would break an older
  collector fails there.
- `FIXTURES_UPDATE=1 pnpm vitest run packages/protocol/test/fixtures.test.ts` writes the
  directory of the current version (see `test/wire-fixtures.ts`).
- The signing key is derived from the public seed in `key.json`. It signs these
  fixtures only. Every value is synthetic.
