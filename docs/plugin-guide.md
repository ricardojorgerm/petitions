# Plugin contracts

[AttestationProvider](../packages/core/src/ports.ts) defines identity attestation. The server does not load providers. [attestation-none](../plugins/attestation-none/src/index.ts) returns `attestation-unavailable`. The site makes no unique-person guarantee.

## Optional server modules

A server module is trusted deployment code. Set `SERVER_PLUGINS` to distinct, comma-separated absolute `file:///` URLs without hosts, queries or fragments. The default loads nothing. Git and the Docker build ignore every folder under `plugins/` except `attestation-none`. Missing or invalid modules prevent startup. A database leak includes module tables. See the [threat model](threat-model.md) for the reference deployment's timing guarantees.

### Lifecycle and routes

Default-export a [ServerPlugin](../apps/server/src/plugins.ts) with a unique `id` and `setup({ dependencies, sql })`. Setup runs after host migrations and public storage setup, before serving traffic. Run module migrations here. Return a runtime with optional hooks.

- Asynchronous `routes(app)` registration fails. The host serves `/static/`. The host supplies session state. The module checks permission for each action. API writes use the host write limit by default.
- List session-aware API paths in `sessionPaths`. Startup rejects paths outside `^/api(/[a-z0-9-]+)+$` or under public bases such as `/api/tickets` and `/api/petitions`. These paths and descendants join the account API and read live data.
- Other routes join the public site before petition slugs. They have no session. Reads, including HEAD, use the published snapshot. Only page requests may set the language cookie. Middleware stays within the part selected by its path.
- For passkey-confirmed administrator actions, use [signedAdminAction](../packages/core/src/services/administration/signed-action.ts) with `challengePurpose.module(id)`. IDs here match `^[a-z][a-z0-9-]*$`. Call `claim` inside the write transaction or a rollback can consume the challenge.
- `tick()` runs without overlap within a process. Separate processes can run it concurrently.
- `stop()` runs in reverse setup order after traffic and the current tick drain, before pool closure, within the shutdown grace period. Setup failure stops the modules already set up. A setup that throws must release its own resources.

## Host hooks

See [ServerDependencies](../apps/server/src/dependencies.ts).

- `accountExtensions` adds local links with `href` and either `labelKey` or plain `label` to the signed-in account area.
- `pageExtensions` adds same-origin `{ script: { src, integrity } }` modules and `{ style: { href, integrity } }` stylesheets to the account page, the petition editor and an author's own petition. Pages load them only once someone is signed in. Serve the assets and compute SRI hashes at setup. CSP applies.
- `onPetitionPublished({ accountId, petitionId })` runs after commit. Retries can repeat the hook. Failures raise a content-free alert and leave publication intact.
- `onReportFiled({ petitionId, reportId, fromAuthor })` runs in the background after a report or author review request is recorded, outside the response path.

### Identity

Identity status is separate from signed documents. Public identity pages use `no-store`. Resolve status per request. Modules own storage, matching, binding and attribution policy.

- `validateProfile(profile)` returns a nonempty error string to reject with `profile-invalid` or `undefined` to accept. Derive verification from current fields, not from a status the user supplies.
- `resolveAuthorIdentity({ accountId, petitionId? })` returns a live [AuthorIdentity](../packages/rendering/src/author-identity.ts). The petition view requests it even without a profile. With a `petitionId`, return only an attribution recorded for that petition, never one inferred from a name or a replaced binding. Display failures fall back to unverified presentation.
- `resolveAuthorContact({ accountId, petitionId? })` supplies a verified author's eligible contact after the same-origin POST. Missing contacts and resolver failures refuse disclosure. A verified identity has no fallback to frozen contact data. Set `contactPath` to the local contact page and omit the address.

Read `data-verification` and optional `data-profile-handle` on `.author-identity`. The badge is `[data-identity-action]`. Mount controls in `[data-identity-slot]` on the account and editor pages.

Only the account page, editor and author's own petition after the author check announce `identity:own-profile` and set `document.documentElement.dataset.ownProfile` to the viewer's profile handle. The event can fire before a module loads, so read the dataset too. Do not call session APIs on other petition pages: that links accounts to views.

Listen for `identity:editor-ready` (`detail` has `slot`, `hasProfile`, `editable` and `saveProfile()`, which resolves to whether a profile exists) and `identity:profile-saved`. Dispatch `identity-extension:ready` after registering listeners to request the current editor state.

### Moderation

`moderationChecks.signals(petitionId)` supplies category, confidence, plain summary and day. `status()` appears under Administration → Settings. The terms say that checks read only public petition text and report text and may hide a petition.

The only automated action is `hideForReview({ petitionId, category, expectedRevision, checkId })`. It unpublishes a public petition for `hate`, `spam`, `personal-data` or `illegal` pending human review. The public log and the author see the category `under-review`. Only the administrator sees the suspected one. `checkId` takes 1 to 80 letters, digits, `_` or `-`. The actor is `automated` with `credentialId: null`. History, public log and author notice mark the action as automated. Hidden, removed or previously human-reviewed petitions are ineligible. `moderation.automatedHidesPerDay` defaults to 10 site-wide. The hide remains pending until human review.

Under Administration → To review, modules follow Petitions and Reports. The queue UI does not authorise review actions.

1. Listen for `admin:queue-ready` on each draw. Call its `section(id, title)` with a plain title and an ID matching `^[a-z][a-z0-9-]{0,31}$` except `petitions` and `reports`. Render into the returned panel, reused across draws.
2. Dispatch `admin:queue-count` with `{ source, count }`. Use the section ID as `source`. The count appears on the section and contributes to the tab total.
3. Link to `#admin/queue/<id>`. Use `drop(id)` to remove the section.

## Archive hook

For [instance transfers](instance-export-import.md), implement `ServerPlugin.archive` (`PluginArchive`). Loading fails for IDs or kinds outside `^[a-zA-Z][a-zA-Z0-9_-]*$` or named `constructor` or `prototype`.

- List unique `kinds` in restore order and all `tables`, including transient and schema tables. Export warns about undeclared tables containing rows. `emptied` lists tables cleared by `--replace`.
- Supply `migrate(sql)`, `holdsData(sql)`, `read(sql, kind)` and `restore(sql, kind, records)`. Import runs migrations without `setup`. Consume every record inside the restore transaction.
- Map each kind's `owners` fields to `account`, `petition` or `petitionChange`. A change field holds its `seq` and requires exactly one petition field. Naming an actor as an owner makes recovery drop the record if it drops the actor.
- `--recover` skips and reports records with skipped owners and keeps ownerless kinds whole. A failed module file makes the module unavailable. Modules without hooks are excluded. Check the export's `modules:` line. Import refuses unsupported module records unless you use `--skip-missing-plugins`.

[pluginRecordArchive(migrate, sources, transient, schema)](../apps/server/src/archive/plugin-archive.ts) takes a table, ordered field list, sort order and optional owner fields per kind. Restore requires exactly the listed camel-case fields. Omit serial columns. New defaulted columns stay out until listed. Changing the field set requires a compatible module version or importing without that module.

Transient tables count for `holdsData` and `emptied` but are never exported. Schema tables such as migration ledgers are declared only. Neither export nor replacement changes them.
