# Instance export and import

Move [persistent state](#contents-and-boundaries) between hosts, databases, domains or compatible releases. Verification checks internal consistency. It cannot authenticate the archive or its operator, or recover absent data. **Keep archives private because the files are unencrypted.** Signer records remain sealed.

Run commands from a checkout or use [Node in the image](../apps/server/deploy/README.md#running-the-commands) (`node apps/server/src/cli/instance-cli.ts` followed by `export`, `import` or `verify`).

## Moving to a new release

1. Take a plain `pg_dump` of main and secure `SERVER_SECRET` separately. Retain the old release, backups and journal volumes for rollback.
2. Block new traffic. Keep publication running until all accepted scratch batches reach main. Inspect `pnpm scratch:status` and the committed cutoff. Stop every app process.
3. On the source release, set `DATABASE_URL`, `SERVER_SECRET` and the server's `SERVER_PLUGINS`. Set `PETITIONS_RELEASE` at image build time. Export refuses a nonempty directory or a destination **inside a Git worktree**.

```sh
pnpm instance:export /srv/backups/instance-archive
```

4. Check the `modules:` line and require exit 0. Keep the archive with the release named in `manifest.json`. Verify with the target release before retiring the source. This step requires no database, modules or secret.

```sh
pnpm instance:verify /srv/backups/instance-archive
```

5. If verification fails, correct the source and export again or stay on the old release. [Recovery](#damaged-archives) can omit data. Check the [rescue options](#rescue-options) for each loss.
6. Set `DATABASE_URL` to an empty target and configure the secret and modules there. [Import](#import), then check the database.

```sh
pnpm instance:import /srv/backups/instance-archive
pnpm instance:verify
```

7. Apply the [removal and secret rules](#server-secret-and-removals). Configure origin, RP ID, fresh scratch journals and SMTP. Start privately and check readiness, public projection, mail, recovery sign-in and the independent monitor. Keep the source stopped once the target accepts writes.

## Contents and boundaries

Export takes a repeatable-read snapshot of **main only**. Concurrent changes and acknowledged intake still in scratch can be missing. If main lists a scratch node, export warns even after a drain. It cannot count pending operations and the warning alone leaves the exit status unchanged.

[ARCHIVE_KINDS](../packages/core/src/archive-format.ts) lists records in restore order. [Record schemas](../packages/core/src/archive-records.ts) cover accounts, credentials, encrypted keyrings, vaults and drafts, profiles, administrator and deletion records, signed petitions, changes, removals, moderation, reports, limits, current, retired and pending logs, sealed signatures and withdrawals, retrievals, groups, commitments and ticket state.

- Restore preserves revisions, counters, report status and group change slots. Application storage functions restore facts. Checks derive petition fields from signed documents, replay moderation under current rules and compare membership roots, sizes and log hashes. The target rebuilds projections, cutoff, search and sequences. Purged and removed payloads stay empty.
- Exclusions include configuration, `SERVER_SECRET`, browser storage, public projections, scratch, challenges, retry caches, queued mail, quota counters, attestation statements and shared lists. Authors need a new link after import.

### Modules

Export, import and database verification load modules from the command's own `SERVER_PLUGINS` without calling `setup`. Check each `modules:` status. Only modules with an [archive hook](plugin-guide.md#archive-hook) participate. Back up others separately.

- A module that fails to load or validate blocks import and database verification. Export records the problem and continues. Undeclared nonempty tables outside core exclusions trigger warnings, raw copies and exit 1. Database verification also exits 1 for uncovered tables. Check the module environment and re-export.
- Import refuses archived modules missing on the target or lacking archive support. `--skip-missing-plugins` permits those omissions and export problems scoped to `module` or `table` only. It reports skipped modules and counts. Keep the archive. **Missing restrictions can expose previously withheld content.**
- For incompatible record kinds or fields, use the exporting module version or remove that module from `SERVER_PLUGINS` and explicitly skip it.

## Export

The exporter isolates reads inside the snapshot. It skips unencodable rows, preserves the readable prefix of a failed kind and records problems with scope, name, reason and applicable counts. A migration mismatch or failed metadata read is a problem. Stored petition fields that disagree with signed documents produce findings. The archive keeps the signed facts.

Exit 0 means success. Exit 1 means failure or a partial or incoherent export. Check the final output before using any files. Invalid arguments or settings exit 2. A failed archive write attempts to remove staged output.

New destinations stage beside the target as `.<name>.partial-…` and rename on completion. Empty mount points stage inside as `.partial-…` and move `manifest.json` last. Only one export can claim a destination. Treat a missing manifest as unfinished. Remove leftover staging directories only after checking no export is running.

New directories use mode 0700 and files 0600. The image runs as `node`. Use `docker exec --user "$(id -u):$(id -g)" …` for host ownership. Root hands files to the destination directory owner's UID and GID. Export and import stream records in batches, but checks hold identifiers, references and group leaves in memory.

### Layout and manifest

```text
manifest.json
records/<kind>.ndjson.gz
records/plugins/<pluginId>/<kind>.ndjson.gz
raw/<table>.ndjson.gz
```

Each line holds one record. Bytes use base64url, instants ISO strings and days `YYYY-MM-DD`. The manifest includes format and version, creation time, release if supplied, applied migrations, blob revision, exclusions, optional keyed secret fingerprint, problems, raw copies and file SHA-256, byte and row counts. A failed migration read records an empty list and a problem.

For each epoch, the manifest copies the ID and public keys for tickets, admission, guests and guest withdrawals. Announcements hold their hashes. The digest covers the canonical manifest excluding itself. Anyone able to rewrite the archive can recompute its unkeyed hashes. The manifest has no signature.

### Raw tables

Export attempts a raw `row_to_json` copy of affected and uncovered tables with column names and PostgreSQL types in the manifest. Import names these tables and never restores them. Check raw files separately. To restore a raw table manually, use the exporting release's schema and run `psql` from the archive directory. This example assumes an empty matching `vaults` table.

```sql
create temporary table raw_rows (row jsonb);
\copy raw_rows from program 'gunzip -c raw/vaults.ndjson.gz' with (format csv, quote e'\x01', delimiter e'\x02')
insert into vaults select (jsonb_populate_record(null::vaults, row)).* from raw_rows;
```

## Verification

`pnpm instance:verify <dir>` checks the manifest, gzip record files, hashes, sizes, counts, core record shapes and epoch key copies. Module files receive integrity and count checks. Module record validation runs on restore. Exit 1 covers findings, export problems and unreadable log entries without a later rescue.

Without a directory, `pnpm instance:verify` reads the database, checks stored petition fields and moderation, reads configured module records and reports uncovered tables.

Both modes check references between accounts, credentials and wraps, petitions and removals, immutable document hashes, publication assertions and logged evidence, epoch announcements, moderation revisions, group changes against commitments and announcements, and log sequences and chains. An assertion's recorded origin and RP ID must agree. There is no trusted-origin allowlist. Retired generations are checked as chains from genesis. Verification fails unless the next log opens with a `recovered` entry naming the retired head.

## Import

Strict import verifies before writing. It refuses incompatible formats, damaged files, malformed records, coherence failures, unresolved export problems and unreadable log entries. Even recovery requires an intact, readable v4 manifest with a valid digest.

Import refuses a nonempty target by default. **Stop the target before using `--replace` because it deletes existing data.** It clears archived and reset tables, public read tables, `intake_*` tables, `scratch_migration_places` and participating modules' declared `emptied` tables. It leaves the scratch node and shard registry and external journals in place.

Target migrations run before the data transaction and remain applied on rollback. Source migrations are provenance only. New columns take target defaults. A refused write or failed readback rolls back data. Readback checks counts, coherence, derived petition fields and moderation.

Import-only options are `--replace`, `--skip-missing-plugins`, `--old-secret-file`, `--recover`, `--rescue` and `--dry-run`. The last two require `--recover`, which excludes `--replace`. Success and completed dry runs exit 0, failures 1, invalid arguments or settings 2.

### Damaged archives

Keep the original. `--recover` requires an empty database, matching secret or rotation credentials and the archived modules or `--skip-missing-plugins`. For a recoverable refusal, the CLI tries a dry run and lists applicable rescue options and costs. Read the `note:` lines before importing.

```sh
pnpm instance:import /srv/backups/instance-archive --recover --dry-run
```

This stages a private copy and runs pre-write checks. It reports omissions and counts without migrating or writing the database. Recovery needs writable space beside the archive outside Git. It removes `.<name>.recovery-…` afterwards. Check for private copies after interruptions and delete them when idle. A recovery report warns about passkey compatibility when releases differ or are unnamed.

### Rescue options

Pass `--recover --rescue <name>[,<name>…]`. Only named options apply.

- `log` retains chained unreadable entries and can reannounce group roots supported by member commitments. Unreadable payloads supply no evidence. Dependent records still require other evidence.
- `petitions` retains unannounced petitions whose stored assertion verifies against the stored document hash and the named key, provided no other account holds it. Invalid moderation excludes the petition. Removed petitions lack a document. Only the author signature confirms publication. Signable petitions gain a `close` change on the restore day. Open petitions close and those in adhesion archive.
- `epochs` retains unannounced epochs matching the manifest key copy and their spent records. They return ended, without private keys. Issued tickets cannot be used.
- `restart` retires the surviving chain unchanged as the next generation at `/api/transparency/retired?generation=<n>`, linked from the logs page. It starts a new log with the retired head and repeats announcements. The CLI suggests this when recovery cuts the log. Browsers restart at entry one. Monitors require every observed head unchanged and a restart following a head at least as recent as their last. Success with this alert exits 3.

Effective rescues add one public `recovered` entry with archive digest, release, preceding head, any retired generation and effective options. New entries reannounce retained publications, moderation, keys, roots and closures. Existing entries stay unchanged. The monitor reports recovery. A failed strict check blocks import of the staged result.

### What recovery leaves out

- A failed file loses all records, reported together. Individual malformed or incoherent records and their dependants are omitted. An incomplete kind in the manifest counts as loss even if its file verifies. Lost deletion tombstones can allow reuse of author identifiers.
- The public log stops before the first broken link or, without `--rescue log`, unreadable entry. Check the report for lost group announcements, publications, moderation and epochs. Without restart, reused sequence numbers can appear as forks to monitors and mirrors.
- Each damaged signature log stops before its first broken link. Counts resume from retained entries. Reused numbers can appear as forks. Surviving signatures still reach the author.
- Unverifiable moderation, removals or withdrawals exclude the affected petitions. A wholly unreadable withdrawal notice excludes every petition with signatures. Lost retrievals mark their signatures and notices undelivered. The next export can repeat them.
- Incomplete spent tickets, admissions or allowances end the epoch and remove private keys. A lost epoch can be rebuilt ended from complete logged windows and protocol parameters plus manifest keys matching all announcements. Issuance and redemption stop for that epoch. Check the reported end date. Without matching evidence the epoch stays out and replacement announcements can trigger duplicate findings.
- Module records follow their declared owners. Failed module files require `--skip-missing-plugins` to omit the module. Recovery recreates a missing default members group and rebuilds limits from the latest retained change or defaults.

## Format rules

- `ARCHIVE_VERSION` is 4. Versions 2 and 3 require a compatible exporting release or a fresh instance. Record shape changes require a version bump and migration. Resolve new stored fields in [archive-restore.ts](../packages/core/src/archive-restore.ts). Compatibility tests use the [v4 import](../apps/server/test/fixtures/instance-archive-v4/) or [v3 refusal](../apps/server/test/fixtures/instance-archive-v3/) fixtures.
- Sealed records and statements use `_version` ([SEALED_VERSION](../packages/core/src/field-model.ts)). A layout change needs a distinct version and a reader for prior records or those records become unreadable. Known versions discard unknown fields. Unknown or absent versions are set aside.
- Chained unreadable payloads supply no facts. Browsers and monitors skip them and the monitor warns. Strict archive checks require a later rescue covering them. Mismatches between a row's kind or petition and its payload are findings.

## Server secret and removals

Transfer `SERVER_SECRET` separately. Import requires it. A keyed fingerprint detects mismatches. Without a fingerprint import tests sealed ticket keys with the supplied old secret or, by default, `SERVER_SECRET`.

To rotate, set the target secret and supply the source through `--old-secret-file` or `OLD_SERVER_SECRET`. Import re-seals ticket private keys, drops deleted-account tombstones and permits reuse of those identifiers. Saved guest receipts stop opening, losing access to stored withdrawal secrets. Sessions and unredeemed email links stop working.

**An older archive can restore removed text and signatures.** Keep a dated list and reapply all later removals through administration before public traffic.

## Domains and passkeys

Publication evidence retains its signed origin and RP ID hash. Verification uses the original challenge and key. New links, social images and email use the target configuration. Queued mail, authenticator secrets and browser history do not transfer.

Passkeys remain bound to their RP ID. After an RP ID change, users need a recovery code to sign in and add a new passkey. Without a usable passkey or recovery code, the account cannot be recovered.
