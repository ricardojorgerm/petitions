# Petições

Petições is an open-source petitions site with a [region pack for Portugal](regions/pt/). Signers' browsers encrypt their details with HPKE for the author. The author reviews signatures, applies withdrawals, selects fields, previews raster pages and generates a PDF locally for delivery. PDF generation never uploads signer details.

Accounts use passkeys and recovery codes. No username, password or account email is required. Publication is immediate, with immutable text and authenticated authorship evidence.

Signing uses one-time blind-RSA tickets and, for members, anonymous Semaphore proofs. Production accepts signatures into durable scratch storage. Public counts and membership advance on committed clock updates. There is no public lookup by signer. See the [threat model](docs/threat-model.md) for the limits of these guarantees, the public logs and the independent monitor.

## Development

Install Node 24+, pnpm 10.28.0 and PostgreSQL 16 with ICU. The commands below use your local PostgreSQL role (`$USER`) with permission to create databases over localhost. Without an override, `DATABASE_URL` defaults to `postgres://petitions:petitions@localhost:5432/petitions`.

```sh
git clone https://github.com/ricardojorgerm/petitions
cd petitions
pnpm install --frozen-lockfile
createdb -h localhost petitions
export DATABASE_URL="postgres://$USER@localhost:5432/petitions"
pnpm build
ANONYMITY_FLOOR=2 pnpm dev
```

Open http://localhost:3000. Development keeps mail in memory unless both `SMTP_URL` and `MAIL_FROM` are set. Without `SERVER_SECRET`, a restart makes encrypted server state unreadable.

For local settings, copy [config/site.example.ts](config/site.example.ts) to `config/site.ts`. `site.name` applies in every language. See [branding](apps/server/deploy/README.md#branding) for appearance settings. `site.locales` enables languages from `locales/`. Select one with `?lang=<code>`.

## Production

Follow the [deployment guide](apps/server/deploy/README.md) and [operations checklist](docs/ops-checklist.md). Use PostgreSQL for main, one Valkey journal per app server and Caddy for HTTPS. Set `SCRATCH_VALKEY_URL`, a persistent `SERVER_SECRET`, `SMTP_URL` and `MAIL_FROM`. PostgreSQL handles main replication. Each Valkey syncs to its volume. Configure scratch copies for takeover across nodes.

## Moving an instance

Block traffic, drain scratch and stop the source. `pnpm instance:export <dir>` writes a hashed snapshot of main and participating modules. Move configuration and `SERVER_SECRET` separately. Queued mail is excluded. On the same or a compatible later release, `pnpm instance:import <dir>` verifies and restores the records into an empty database.

Publication assertions retain their signed origin. A change of RP ID requires a recovery code and a new passkey. See [instance export and import](docs/instance-export-import.md).

## Verification

Use isolated test services. See [test setup](CONTRIBUTING.md#tests) for `TEST_DATABASE_URL`, `SCRATCH_VALKEY_TEST_URL`, `SCRATCH_VALKEY_TEST_CONTAINER` and `LIST_STORAGE_TEST_URL`. The journal tests stop Valkey and truncate its log.

```sh
pnpm typecheck
pnpm lint
pnpm depcruise
pnpm test --coverage
pnpm build
pnpm size
pnpm exec playwright install chromium
pnpm test:e2e
SCRATCH_VALKEY_TEST_URL=valkey://127.0.0.1:16379 pnpm exec playwright test --project split
python3 tools/privacy/journal-probe.py
```

The journal privacy probe starts a disposable container. See the [documentation index](docs/README.md) for specifications and guides.

## Licence

Copyright 2026 ricardojorgerm and contributors. Licensed under the [EUPL-1.2](LICENSE).
