# Operating Petições

Use the [container guide](../apps/server/deploy/README.md) or [Kubernetes manifests](../apps/server/deploy/kubernetes/README.md). For direct installs see the [systemd unit](../apps/server/deploy/petitions.service) and [Caddyfile](../apps/server/deploy/Caddyfile).

## Configuration

- Mount a private [site configuration](../config/site.example.ts). Set `site.origin` (no trailing slash), `site.rpId` and `site.name`. Optional `site.operator` supplies the name and contact on the terms page. `site.sourceUrl` links to the [source](https://github.com/ricardojorgerm/petitions) over HTTPS. Changing the RP ID requires a recovery code and a new passkey.
- In Administration → Limits, set the site's time zone, registration and publication caps, admissions, domain shares, mailbox quotas, device slots and ticket allowance. Check `rateLimits.exemptDomains`. Unlisted webmail providers share one domain quota each. Operational limits refresh at runtime. Protocol changes apply to newly created epochs.

## Launching a site

The anonymity floor applies to member signatures only. Set `anonymityFloor` before launch (default 10, minimum 2, administrator maximum 100,000). Changes under Administration → Limits → “Mínimo de membros registados para assinar” require a passkey and appear in the public log. Check existing epochs there. With the current and next epochs already created, allow up to two epochs (7 days each by default).

Member signing starts when a published group reaches the floor. A new member opens the admission email in the same browser profile that started signing. Publication takes at least one slot boundary after admission. Check “Registos de transparência” or query the site's origin.

```sh
curl -fsS "$SITE_ORIGIN/api/groups/members" | jq '{floor: .anonymityFloor, logged: .leafCount}'
```

Once `logged >= floor`, waiting members can reopen their links before `windows.pendingSignatureHours` expires (default and maximum 72 hours). Expired links require signing again.

### Email timing

Mail goes in batches at slot boundaries (default 15 minutes). `windows.emailDelayMinutes` defaults to `{ min: 0, max: 0 }`. The longer option, `windows.emailPrivateDelayMinutes`, adds a random 240–1,440 minutes by default.

Startup rejects any of these combinations.

- A delay over 24 hours, a private minimum below one slot or a `windows.slotMinutes` value that does not divide a day.
- `windows.pendingSignatureHours` below the longest delay plus two slots or above 72 hours. Administration checks new slot lengths too.
- `windows.ticketRedemptionGraceHours` or `windows.rootHistoryHours` shorter than the pending lifetime.

## Storage and recovery

- Watch the [shard alerts](../apps/server/deploy/README.md#copies-of-each-shard) and `pnpm scratch:status`.
- Back up main, journals and `SERVER_SECRET`. [Recovery](../apps/server/deploy/README.md#initialization-and-recovery) covers restores and lost nodes. A [move](instance-export-import.md#moving-to-a-new-release) uses an instance archive.
- Never delete `pg_wal` files manually because it can destroy the database. `docker compose down --volumes` deletes the deployment's named volumes.

## Monitoring

`scheduler-tick-overdue` means a round has run for one slot and blocks the next. Pages retain the committed cutoff and flag delays over two slots.

Run `python3 tools/privacy/journal-probe.py` to check journal behaviour. To check a release, supply independent build hashes, including `semaphore-wasm`, `semaphore-zkey`, `render-worker` and `share-pdf-worker`. The state file preserves earlier log heads. Take the hashes from your own build:

```sh
jq '.entries | map_values(.integrity)' apps/server/static/build/manifest.json > hashes.json
```

```sh
pnpm monitor --site "$SITE_ORIGIN" --intake --expected hashes.json --state monitor-state.json
```

Exit 1 means a failed check. Exit 3 means all checks passed with an alert for a public log restart (`--rescue restart`) retaining the old log unchanged.

## Administration

Run `node apps/server/src/cli/admin-cli.ts` [inside the app container](../apps/server/deploy/README.md#running-the-commands). Use the one-time setup code within a day, add a passkey and save the new recovery code. Running the command again removes the administrator's passkeys.

## Retention

- Ticket keys and spent data are removed after redemption closes.
- After `retention.purgeAfterArchiveDays` in the archive (default 180 days), purge clears ciphertexts, sealed statements, petition key wraps and retrieval tokens and ends shared links.
