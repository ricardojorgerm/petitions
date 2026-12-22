# Architecture

The browser encrypts each signature for the author. The server verifies tickets and proofs, stores sealed records and publishes logs. The author opens and reviews the list locally. The [protocol](protocol.md) defines messages, hashes and keys. The [threat model](threat-model.md) states what is protected and what is not.

## Packages

| Path                                    | Responsibility                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| `apps/server/`                          | Hono routes, views, static assets, build and deployment                          |
| `apps/client/`                          | Browser pages, device storage and workers                                        |
| `packages/rendering/`                   | Shared rendering, field inputs and escaping                                      |
| `packages/sealed-forms/`                | Sealing, opening, creator signatures and proof contracts                         |
| `packages/crypto/`                      | Protocol derivations, wrapping, recovery, tickets and assertions                 |
| `packages/core/`                        | Lifecycle, services, ports, fields, configuration and translation                |
| `packages/adapter-postgres/`            | Storage, migrations, locks, scratch and publication                              |
| `packages/adapter-smtp/`                | Nodemailer transport for the core's sealed queue                                 |
| `packages/adapter-s3/`                  | Shared list files on path-style S3 via aws4fetch                                 |
| `plugins/attestation-none/`             | No identity verification                                                         |
| `regions/pt/` and `regions/_template/`  | Portugal's pack and the DNI/NIE and CPF examples                                 |
| `locales/` and `config/site.example.ts` | Interface catalogs and operator settings validated by Zod                        |
| `tools/privacy/` and `tools/monitor/`   | Journal probe and independent monitor                                            |
| `tests/e2e/` and `tests/helpers/`       | Playwright flows, virtual authenticators, PostgreSQL harness and protocol actors |

[Core ports](../packages/core/src/ports.ts) include `Storage`, `Mailer`, `Clock`, `Random`, `SecretBox`, `AssertionVerifier`, `AttestationProvider`, `FieldRegistry` and optional `SharedFiles`. The browser's replaceable [Transport](../apps/client/src/lib/site/api.ts) uses fetch. Core [groups](../packages/core/src/services/membership/groups.ts) and [logs](../packages/core/src/services/site/logs.ts) use `Storage`.

## Key material

[Account keys](../packages/crypto/src/protocol/keyring.ts) stay separate from passkey signing keys. The first COSE public key determines `accountId = base64url(H(L(account) ‖ COSE public key))`.

1. The browser evaluates the passkey PRF with `H(L(prf))`. HKDF with salt `accountId` and info `L(kek)` derives the passkey's key-encryption key.
2. AES-256-GCM unwraps the Account Master Key (AMK). Each wrap authenticates `L(amk-wrap) ‖ accountId ‖ kind` plus the credential ID for passkeys. The recovery code derives a separate wrap key and recovery sign-in key.
3. The AMK protects the keyring (anonymous identity, optional author identity and petition keys), vault, receipts and drafts. The keyring separates credential-indexed wraps from the recovery wrap and public key.
4. The first keyring write supplies its public key and signature. The server rejects later writes that fail verification under that key. The server finds recovery keys by SHA-256 digest.

The [layered keys worker](../apps/client/src/workers/layered-keys-worker.ts) derives a seed per algorithm, e.g. `HKDF(AMK, accountId, L(keyring-write-<part>))`. Both parts of a [layered key](../packages/crypto/src/primitives/layered-keys.ts) sign `H(label ‖ H(public key) ‖ message)`. Unknown suites are refused.

### Device storage

- A non-extractable IndexedDB key protects pending email signatures (up to 72 hours) and the device AMK pending a PRF wrap or for passkeys without PRF. The next eligible sign-in completes a pending wrap without another prompt. Sign-in, passkey addition and sign-out remove the device AMK once every passkey has its own wrap.
- A per-tab cache combines an IndexedDB key and sealed `sessionStorage` blob. The application expires it after 15 minutes.
- Confirmed member receipts expire locally 7 days from their original day. Explicit restore may display older encrypted server history in memory. Acknowledgement clears used allowance tickets and retry bodies.
- [Device tables](../apps/client/src/lib/site/device-tables.ts) declare prefixes, sealing, validation, expiry, locking and ownership. [All tables](../apps/client/src/pages/all-device-tables.ts) load before a privacy sweep or account deletion. Account deletion clears that account's records. Public caches include 96-batch group checkpoints and the verified transparency index of heads, publications and epoch keys.

## Lifecycle

[Lifecycle rules](../packages/core/src/lifecycle.ts) and [model tests](../packages/core/test/lifecycle.test.ts) cover `draft → open → closed → adhesion → archived → purged`. Adhesion is optional. Transitions take `FOR UPDATE`, submissions and notices `FOR SHARE`. Scheduler jobs use advisory locks.

## Authoring and publication

Drafts have encrypted local checkpoints and revision-checked background sync. The editor's service worker caches its generic page and public assets only.

Publication commits the document, the author's signature, its evidence and the public projection in one transaction on main. The petition is visible immediately. Its first signature enters the count at the next tick. The publication identity is created once per account, kept in the keyring and never joins a membership group. On the author's own petition the client blocks ordinary signing.

## Signing

1. A fresh local unlock checks unexpired attempts and receipts. Email confirmation uses the waiting record without another unlock. A cross-tab lock lets the first sent attempt replace unsent ones.
2. The client checks the logged publication, the group and the ticket keys. The signing worker seals the record and statement.
3. The server checks lifecycle, version, size, ticket, root and proof. Only ticket spending enforces uniqueness.
4. Each accepted submission stores a [sealed statement](../packages/core/src/statement.ts) and queues a ciphertext hash.

Attempts below the anonymity floor stay sealed on the device and are retried on a later visit within the pending lifetime. The session cookie is scoped to `/api/` and signing, withdrawal and confirmation requests omit it. The account page works from cached state and the public log until account data changes.

Tickets come from [email admission](../packages/core/src/services/membership/tickets/admission.ts) or the weekly [allowance](../packages/core/src/services/membership/allowance.ts). [Renewal](../packages/core/src/services/membership/renewal.ts) moves members to a new group. During the overlap an account-page unlock migrates the member's commitment within the daily admission budget.

[Browser flows](../tests/e2e/flows.spec.ts) check the number of passkey prompts per task.

## Intake and publication clock

Each node keeps its shards in memory and writes a journal block to its own Valkey every second. A signature, withdrawal, admission or migration is acknowledged once it is durable there and on the listed [copies](../apps/server/deploy/README.md#copies-of-each-shard).

At each slot boundary main imports the closed batches with idempotent receipts. One transaction publishes roots, logs, lifecycle and Explore changes, the public projection and the clock. Scratch cleanup follows the commit. A failed transaction keeps the previous cutoff. Without scratch, [direct intake](../packages/core/src/services/direct-intake.ts) runs the [same import](../packages/core/src/services/intake-import.ts) in the request's transaction.

Public reads use one repeatable snapshot with the read schema first (`public_read` beside `public`). Views expose published columns and reflect removals, moderation and author changes at commit. In production each server keeps a finished [page](../apps/server/src/kept-pages.ts) for a minute, so a page can show a change that much later.

Boot configuration is frozen. [Runtime settings](../packages/core/src/settings.ts) replace snapshots after limit and epoch changes.

## Delivery

A signed retrieval records `exportNo` and queues its log entry before serving pages of up to 500 notices and submissions. A resume token lasts 10 minutes by default. The delivery page opens a full list. The API also supports supplementary exports.

1. The delivery page authenticates the document, version, evidence and petition key.
2. The [render worker](../apps/client/src/workers/render-core/open.ts) opens each page while fetching the next. It checks the author's row against the evidence, checks field shapes and applies verified withdrawals. Rows that fail are set aside.
3. The author picks fields and previews A4 pages, laid out and drawn on demand. Signer text stays out of the DOM.
4. The browser builds the PDF from page images for download or sharing, through a worker or a local buffer where streaming is unavailable.

The author's row stays first and cannot be withdrawn. Withdrawn and uncounted rows show struck numbers. Cancelling, closing and signing out stop the drawing.

For a [shared link](protocol.md#8-shared-list-link) the browser locks the PDF and uploads it in parts through the app to `SharedFiles`. Main holds `shared_lists`. A petition has at most one live link and one unfinished upload. Each server removes expired files outside the scheduler.
