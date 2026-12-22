# Container deployment

Run [Docker Compose](compose.yaml) with PostgreSQL 16 for main, one Valkey 9.2 journal per app server and Caddy for HTTPS. For Kubernetes, use the [cluster guide](kubernetes/README.md).

## Prepare

Install Docker Engine and Compose v2. Point DNS at the host. Compose publishes Caddy on ports 80 and 443. The app (3000), node link (3001) and databases stay on internal networks.

The [Caddy configuration](Caddyfile.container) disables access logs and replaces `X-Forwarded-For` with the socket address. While no app server answers, it serves [down.html](down.html). `TRUST_PROXY=1` accepts forwarded addresses from loopback and private peers. An explicit list such as `TRUST_PROXY=10.0.0.5,10.0.1.0/24` narrows that trust.

From the repository root, copy [config/site.example.ts](../../../config/site.example.ts) to a private absolute path such as `/etc/petitions/site.ts`, readable by the image's user (UID 1000). Set `site.origin`, `site.rpId` and optionally `site.operator` for the terms page. Use literal production values or explicitly pass the variables your config reads into the container.

The [image](Dockerfile) builds the client from `config/site.example.ts` by default. For a custom build, put a **secret-free** copy in the checkout as `config/build-site.ts`. Set `BUILD_CONFIG=config/build-site.ts` in the Compose environment or pass `--build-arg CONFIG=config/build-site.ts` to Docker. The build excludes `config/site.ts`, dotfiles, local state and tests. Other config files ship in the image. Rebuild after a region or depth change. A mismatch between `TREE_DEPTH` and `treeDepth` (default 24) fails the startup check for prover artifacts.

For archive manifests, name the release when you build: `PETITIONS_RELEASE=$(git rev-parse --short HEAD) petitions_compose up -d --build` (default `unknown`). Base images are pinned by digest. The runtime install excludes development dependencies.

## Branding

[config/site.example.ts](../../../config/site.example.ts) lists each optional setting. You can change colours and the named palette, footer and home band colours, TrueType fonts, SVG logo and other images including dark variants, share-card tones, corner radius, boxes, step style, the sky image and Explore layout. `site.text` names a Markdown file per language with the site's own texts, help questions, steps and terms.

Asset paths are relative to `config/`. Match the build and runtime settings and rebuild after changes. Startup rejects unreadable colour combinations and missing or invalid files. Low image contrast raises a warning.

## Environment

Create `/etc/petitions/deployment.env` outside the repository with mode `0600`. Replace all placeholders. Use the same main password in both places.

```dotenv
SITE_HOST=petitions.example.org
SITE_CONFIG=/etc/petitions/site.ts
TREE_DEPTH=24
MAIN_DB_PASSWORD=replace-with-main-password
SCRATCH_VALKEY_PASSWORD=replace-with-valkey-password
MAIN_DATABASE_URL=postgres://petitions:replace-with-main-password@main:5432/petitions
SERVER_SECRET=replace-with-persistent-base64url-secret
SMTP_URL=smtps://user:password@mail.example.org:465
MAIL_FROM=Petitions <petitions@example.org>
```

- Run `openssl rand -hex 32` separately for each database and Valkey password. Hex passwords work in the Valkey URL and ACL. URL-encode other credentials.
- Generate `SERVER_SECRET` (at least 32 bytes, base64url) with `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`. Keep it across restarts or encrypted server state becomes unreadable.
- Set `SMTP_URL` and `MAIL_FROM` or production startup fails. Non-loopback `smtp://` relays require STARTTLS by default. `?requireTLS=false` disables that requirement. Check `mail-relay-down error=…` on repeated failures (`ETLS` for missing STARTTLS).
- Compose passes the app only the variables under `environment` in [compose.yaml](compose.yaml). Add others there, such as `SCRATCH_LOG_SHARD_HEALTH` or `SERVER_PLUGINS`, and change `TRUST_PROXY` there.

## Running the commands

Run these shell functions from the repository root. Add `--profile lists` to `petitions_compose` if using [shared lists](#shared-lists).

```sh
petitions_compose() {
  docker compose --env-file /etc/petitions/deployment.env -f apps/server/deploy/compose.yaml "$@"
}
petitions_cli() (
  command_name=$1
  shift
  petitions_compose exec app node "apps/server/src/cli/$command_name-cli.ts" "$@"
)
```

The image runs Node from `/app` without pnpm. Compose maps `MAIN_DATABASE_URL` to `DATABASE_URL`. Run `pnpm monitor` from a source checkout.

| Source checkout            | Running container                  |
| -------------------------- | ---------------------------------- |
| `pnpm admin:recovery-code` | `petitions_cli admin`              |
| `pnpm scratch:status`      | `petitions_cli scratch-status`     |
| `pnpm scratch:drain <id>`  | `petitions_cli scratch-drain <id>` |
| `pnpm scratch:reconcile`   | `petitions_cli scratch-reconcile`  |
| `pnpm scratch:discard`     | `petitions_cli scratch-discard`    |

Run `instance:export`, `instance:verify` and `instance:import` in a one-off container, because the app must be stopped for a move or an import and its file system is read-only. The user given must be able to write to the mounted directory and read the site configuration.

```sh
petitions_compose run --rm --no-deps --user "$(id -u):$(id -g)" -v /srv/backups:/srv/backups app \
  node apps/server/src/cli/instance-cli.ts export /srv/backups/instance-archive
```

## Self-hosted main

```sh
petitions_compose --profile local-main up -d --wait main
petitions_compose --profile local-main up -d --build
```

This profile uses one PostgreSQL server with replica-capable WAL.

## Managed main

Set `MAIN_DATABASE_URL` to the PostgreSQL connection URL, with the provider's TLS mode, for example `?sslmode=verify-full`. Disable statement and parameter logging, as `compose.yaml` does for the supplied PostgreSQL. Set `MAIN_DB_PASSWORD` to an unused placeholder if Compose evaluates the inactive profile. Run `petitions_compose up -d --build` without `--profile local-main`.

Use PostgreSQL 16-compatible SQL, ICU for Explore and replica-capable WAL. Startup rejects `wal_level=minimal`. Grant migration privileges, including `CREATE` on the database. Back up the live and read schemas together (`public_read` beside `public`, otherwise `<schema>_public`).

## Scratch persistence and failure policy

Each app connects to its own `SCRATCH_VALKEY_URL`. Production requires it. Startup requires a standalone primary with no replicas or cluster and these settings.

```sh
valkey-server --appendonly yes --appendfsync always --save "" --aof-timestamp-enabled no --maxmemory-policy noeviction
```

Use the supplied private network and ACLs. Unauthenticated clients can only `PING`. User `node` has `CONFIG GET`, `INFO`, `KEYS`, `LRANGE`, `RPUSH`, `DEL`, `BGREWRITEAOF`, `SET` and `GET`.

Each journal schedules one block per second, padded to at least 4,096 bytes. Slow writes can skip ticks. The 64 MiB intake budget is divided equally among 16 ticket shards, one membership shard and one withdrawal shard.

Named volumes survive container replacement on intact storage. `docker compose down --volumes` deletes them. Loss of the last journal copy loses unpublished work.

### Health and diagnostics

- Route traffic using `/readyz`. `/readyz/intake` additionally checks local intake without reading payloads. A remote outage affects its shards, which return `busy`. Public reads remain available.
- Docker checks `/readyz/intake`. Compose sets `RESTART_ON_INTAKE_FAILURE=1` and `restart: unless-stopped`. After boot the app probes loopback every 15 seconds with a 5-second timeout. Three consecutive failures trigger shutdown with a 90-second deadline, then restart on the same volume. A sustained database outage also triggers this.
- On `scratch-compaction-delayed`, check the first error and Valkey logs. Slow or refused rewrites retry. `restart required` means the journal stopped. A push unanswered for 18.5 seconds stops it (`Command timed out`). Requests return `busy` after 3 seconds. Restart to replay a stopped journal.
- Set `SCRATCH_LOG_SHARD_HEALTH=1` for restricted per-tick logs of skipped seconds, shard queue bytes and capacity, listed and responding holders, maximum operation lag and publication preparation, transaction and exclusive-lock wait times.

## Scaling

[Add or remove](#nodes-joining-and-leaving) an app and its journal together. In Compose uncomment `app-2`, `journal-2` and its volume and network. `--scale app=N` shares one journal. Only one process can hold its lease, released at clean shutdown or after 10 seconds without renewal.

Budget `MAIN_POOL_MAX` and `PUBLIC_POOL_MAX` per server (Compose defaults to 10 each), plus lock connections. See [connections](kubernetes/README.md#connections). Caddy discovers the `app` aliases and hashes client addresses to replicas. Scaling can reset in-memory limits. HTTP 429 includes `Retry-After` and reports `rate-limited` or `daily-limit`. `surge` alerts report site-wide activity.

By default the public cutoff holds until all shards certify completeness. `intake.maxDeferredSlots` permits 0, 1 or 2 provisional slots. During grace, pages mark counts provisional and snapshots send `X-Petitions-Counts: provisional`. The clock reports `X-Petitions-Complete-Through` after the first complete cutoff. Counts stay at their last complete values and count-dependent work waits. `pnpm monitor --site <origin> --intake` flags provisional publication even with ready intake.

### Read replica

Set `PUBLIC_DATABASE_URL` for a separate standby. Startup rejects this setting without `SCRATCH_VALKEY_URL`. Name it in main's `synchronous_standby_names`. Startup accepts a single name or `N (…)`, `FIRST N (…)` or `ANY N (…)` with N equal to the number of names. Bare multi-name lists, smaller counts and `*` fail. A database identity mismatch raises a warning. Startup does not verify that the reader is among the named standbys. Main waits for standby apply (`remote_apply`).

Public pool sessions use `default_transaction_read_only` and read-only snapshot transactions. Give a dedicated reader `USAGE` on both schemas and `SELECT` on required live tables. Startup creates the public views and grants public-schema reads. The reader uses public projections for `groups`, `petitions`, `petition_versions`, `petition_changes`, `author_profiles`, `ticket_keys`, `ticket_epoch_keys`, `limit_changes`, `retrievals` and `explore_snapshot`.

## Copies of each shard

`SCRATCH_COPIES` sets the target number of copies per shard across the [node link](#the-link-between-servers). A mismatch raises `scratch-copies-setting-differs`. The target is a positive integer including the owner and defaults to 1. Values above 1 require `SCRATCH_VALKEY_URL`. The target can exceed available nodes.

Owners reconcile at startup and every 5 seconds. They choose holders from registered nodes that are neither leaving nor unreachable for 30 seconds. Lowering the target removes excess holders. Acknowledgement waits for the owner and all listed holders to sync. **After 3 seconds an unresponsive holder can be delisted and the write acknowledged with fewer copies.** Reconciliation can add it back.

Run [`pnpm scratch:status`](#running-the-commands) against main for node IDs, addresses, settings, departure state, shard ownership, epochs, holders, actual and desired copies and cutoff age. Registry data remains available with a node down.

| Alert                                                                           | Action or meaning                                                                                |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `scratch-copies-missing`                                                        | Check storage and reachable node count. Affected shards are below target.                        |
| `scratch-shards-taken-over`                                                     | A holder took ownership. Check replacement copies.                                               |
| `scratch-owner-away`                                                            | No reachable copy can take over. Restore the owner.                                              |
| `scratch-registry-behind`                                                       | Nodes have newer epochs than main. [Reconcile](#after-restoring-main-or-losing-a-node-for-good). |
| `scratch-drain-waiting`                                                         | Wait for copies elsewhere or publication.                                                        |
| `scratch-copies-setting-differs`                                                | Align `SCRATCH_COPIES`.                                                                          |
| `scratch-node-unreachable`                                                      | Set `SCRATCH_NODE_ADDRESS`.                                                                      |
| `<name>-cleared`                                                                | The reported condition ended.                                                                    |
| `scratch shard N: two nodes hold different entries at the same epoch and count` | The request returned `busy`. Preserve both journals for inspection before publication.           |

## When a node stops answering

After three consecutive failures, peers pause calls for 5 seconds and immediately return `busy`. Browsers retry. After 30 seconds without an owner response, a [listed holder](#copies-of-each-shard) at the current epoch can take over under the registry lock. Returning owners cannot write their former shards. Obsolete copies clear after import or replacement.

Without a holder, affected shards stay busy and the cutoff holds or advances provisionally. Other shards keep accepting. A lost volume gives the replacement node a new ID. The server never declares the old node lost automatically. Restore it or follow [recovery](#after-restoring-main-or-losing-a-node-for-good).

## The link between servers

Set `SCRATCH_NODE_ADDRESS=host:port` for each node in a cluster and for repair or discard even on a single node. The server listens on `HOST` at that port, separate from `PORT`. Startup rejects a link without `SCRATCH_VALKEY_URL` or on `PORT`.

Every node and repair client needs the same `SERVER_SECRET`. The app neither encrypts nor logs these calls. A proxy or service mesh that logs requests on this port records the time of each pending signature. See the [threat model](../../../docs/threat-model.md#storage).

## Nodes joining and leaving

- Start a node with its own Valkey and link address. It registers in main and receives shards and copies automatically. Requests consult main for ownership. To move a server, start the replacement first.
- SIGTERM or SIGINT marks a node leaving. It transfers ownership during a short intake pause, serves while waiting up to 60 seconds for publication or `SCRATCH_COPIES` copies elsewhere, then stops even if redundancy is reduced. A lone node keeps its shards and skips the wait. Allow at least 90 seconds to stop, including `SHUTDOWN_GRACE_SECONDS` (25 by default) for requests, scheduler and connections. Use `petitions_compose stop app` for a controlled stop.
- `pnpm scratch:drain '<node id>'` marks the node leaving and watches for 5 minutes. Departure continues after timeout. Stop the server yourself. Restarting rejoins it. Peers remove an unreachable departing node after 30 seconds if it owns and holds nothing.
- Deleting a volume before departure can lose its unpublished operations. Check `pnpm scratch:status` first. A returning node clears stale copies after main imports them.

## Shared lists

Leave `LIST_STORAGE_URL` unset to disable links. Use path-style S3 storage or the supplied [Garage service](garage.toml).

1. Set `GARAGE_RPC_SECRET` from `openssl rand -hex 32` and include `--profile lists` in every Compose call. Run `petitions_compose up -d lists`.
2. Run the following in order, substituting the ID from `status`. Save the key ID and secret printed by `key create`.

```sh
petitions_compose exec lists /garage status
petitions_compose exec lists /garage layout assign -z site -c 50G '<node id>'
petitions_compose exec lists /garage layout apply --version 1
petitions_compose exec lists /garage key create petitions-app
petitions_compose exec lists /garage bucket create petitions-lists
petitions_compose exec lists /garage bucket allow --read --write petitions-lists --key petitions-app
petitions_compose exec lists /garage bucket set-quotas petitions-lists --max-size 40GiB
```

3. Set `LIST_STORAGE_URL=http://<key id>:<secret>@lists:3900/petitions-lists?region=garage` and rebuild with the profile. Invalid URLs prevent startup.

Locked lists are at most 100 MB. Full storage returns `busy`. Links expire after 90 days. Authors can extend to 90 days from today or delete a link immediately. `sharedLists.downloadsPerLink` allows 1–100 downloads (default 10). Cleanup removes expired files periodically. Instance archives exclude shared lists. After import, authors share again. Import does not delete old files from the bucket, and the new database has no record of them: empty the bucket after an import.

## Initialization and recovery

Back up main, journal volumes and `SERVER_SECRET`. Journal backups retain pending evidence. Before rollback, publish accepted batches to compatible main storage. Restore matching journals and import receipts.

**Restoring main can resurrect removed petitions, text and signatures.** Main alone records removals. Before reopening, reapply later removals through administration from the record of removals.

### After restoring main, or losing a node for good

Restore main through the latest durable publication because registry repair cannot recreate imported and cleared work. Run one command at a time with `DATABASE_URL` and `SERVER_SECRET` with at least one reachable node. Every node not excluded by `--without` must answer at its `SCRATCH_NODE_ADDRESS` or the command fails. Nodes pause reconciliation during repair and discard. If either reports that a node's step is running, run it again.

For each permanently lost node, `--without '<node id>'` skips calls to it. Repair and discard remove excluded nodes from main and **lose anything held only by them**. Repair does not free shards the lost node still owns in `scratch:status` after 30 seconds. Only `pnpm scratch:discard --lose-unpublished --without '<node id>'` does, so use it instead of repair in that case.

1. `pnpm scratch:reconcile` checks without writing. Exit 0 means no newer shard epochs. Exit 1 reports failure, including the first shard ahead of main.
2. `pnpm scratch:reconcile --repair` changes only lagging shards. It chooses the highest epoch, then most operations, preferring main's owner on ties. The chosen node becomes owner at a new epoch without holders. Upkeep rebuilds copies. Conflicting newest copies remain untouched and yield exit 1. Inspect the reported shards and rerun as needed.
3. **Last resort** — `pnpm scratch:discard --lose-unpublished` empties **every shard on every remaining node**. Without the flag it refuses. It advances epochs above all observed values, retains available owners or uses the first node, and clears holders. Main's public record stays unchanged. All unpublished signatures, admissions, migrations and withdrawals are lost, including acknowledged ones. Tickets unspent in main can be retried while valid.

## Verify a deployment

- From an installed checkout with Node and Docker, run `python3 tools/privacy/journal-probe.py`. It checks the journal settings on a disposable Valkey.
- Run [split and list tests](../../../CONTRIBUTING.md#tests) with isolated `TEST_DATABASE_URL`, `SCRATCH_VALKEY_TEST_URL` and `LIST_STORAGE_TEST_URL`. Measure storage latency and capacity with `pnpm bench:scratch` and `pnpm bench:scratch-signing`.
- Follow the [operations checklist](../../../docs/ops-checklist.md) for independent release hashes and monitoring.
