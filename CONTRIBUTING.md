# Contributing

See the [source](https://github.com/ricardojorgerm/petitions), [threat model](docs/threat-model.md) and [architecture](docs/architecture.md).

## Checks

- Put interface text in every `locales/*.json` file with matching keys and placeholders. Use plain words. Text never implies that the site knows whether someone signed.
- Start code files with the EUPL-1.2 and copyright SPDX comments followed by a blank line.
- Type checks cover strict TypeScript, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and erasable syntax. Node runs ESM sources directly. ESLint rejects explicit `any`. `pnpm depcruise` checks package boundaries.
- Secrets and nullifiers use the `Secret<T>` type, are never logged and are wiped after use. The server never stores [plain hashes](docs/threat-model.md#no-low-entropy-hashing) of names, document numbers, emails or birth dates.
- Submission, withdrawal and email routes use `uniformRoute`. Test replies and timing floors in `apps/server/test/http.test.ts` and `apps/server/test/email-uniform.test.ts`.

## Where to start

- **Fields** — See [region packs](docs/region-guide.md), `packages/core/src/fields.ts` and `packages/core/src/field-model.ts`, `packages/rendering/src/field-inputs.ts` and `apps/client/src/lib/signing/record-form.ts`. Update unit tests and `tests/e2e/flows.spec.ts`.
- **Pages** — Add a route in `apps/server/src/routes/pages/`, a view in `apps/server/src/views/`, an entry in `apps/client/src/pages/` and `packages/core/src/bundles.ts`, a row in `apps/server/src/security/route-policy.ts`, a budget in `.size-limit.json` and a browser test.
- **APIs** — Start in `apps/server/src/routes/api/` and `packages/core/src/services/`. Add a row in `apps/server/src/security/route-policy.ts`. Update `packages/core/src/ports.ts` for storage changes and `apps/server/test/` for coverage.
- **Protocol** — Changing signed or derived values in [protocol.ts](packages/crypto/src/protocol/protocol.ts) or [labels.ts](packages/crypto/src/protocol/labels.ts) breaks compatibility with the current protocol version. Update the [specification](docs/protocol.md), regenerate vectors with `node packages/crypto/test/generate-vectors.ts` and run crypto tests.
- **[Sealed forms](packages/sealed-forms/README.md)** — Check consumers in `packages/crypto/src/index.ts`, `packages/crypto/src/protocol/protocol.ts`, `packages/core/src/field-model.ts`, `apps/client/src/protocol/record.ts` and `apps/client/src/delivery/record-shape.ts`. Check `packages/sealed-forms/test/surface.test.ts` and `packages/crypto/test/sealing.test.ts`.
- **Scratch** — See `packages/adapter-postgres/src/scratch/` and `packages/adapter-postgres/migrations/`. Run the scratch tests.

## Tests

Run the [verification commands](README.md#verification). `vitest.config.ts` sets coverage thresholds. The suite includes known-answer vectors and fast-check properties.

- `pnpm test` runs unit and integration tests. Pure tests need no services. PostgreSQL tests use a fresh schema per file at `TEST_DATABASE_URL` (default `postgres://petitions:petitions@localhost:5432/petitions_test`). `tests/helpers/integration/` provides actors that publish, sign and withdraw.
- Set `SCRATCH_VALKEY_TEST_URL` for split storage. Start Valkey with `--appendonly yes --appendfsync always --save "" --aof-timestamp-enabled no --maxmemory-policy noeviction`. Each node uses a separate database.
- Run `pnpm exec vitest run packages/adapter-postgres/test/scratch-journal.test.ts` separately. Point `SCRATCH_VALKEY_TEST_URL` and `SCRATCH_VALKEY_TEST_CONTAINER` at a **dedicated** second Valkey with the same settings and a volume at `/data`. Tests measure, pause, reconfigure and kill it and truncate its log.
- Set `LIST_STORAGE_TEST_URL` to a test Garage bucket for list storage tests.
- Run `pnpm build` then `pnpm test:e2e` for browser tests with a controllable clock and virtual passkey.

## Pull request checklist

- [ ] Update tests, including page tests for text changes. Run `pnpm test`, `pnpm lint` and `pnpm typecheck`.
- [ ] Check that storage and logs preserve the [privacy guarantees](docs/threat-model.md#what-is-protected).
- [ ] Check wording and placeholders in every locale.
- [ ] Check bundle budgets with `pnpm build` then `pnpm size`.
- [ ] Update the threat model, protocol and guides for behaviour changes.
