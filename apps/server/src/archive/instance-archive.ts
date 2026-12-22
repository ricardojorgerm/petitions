// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An instance archive contains a manifest and gzipped NDJSON files for domain records. Export and import
 * stream records through gzip and hashing. The checker retains indexes proportional to the archive's size.
 */
import { chown, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ARCHIVE_KIND_TABLES,
  appliedMigrations,
  appliedMigrationsOrNone,
  archiveQueries,
  createTransactionStorage,
  lockArchive,
  migrate,
  rawTable,
  readScratchShards,
  releaseMigrations,
  unaccountedTables,
  withSnapshot,
  type Sql,
  type SqlQueries,
} from "@petitions/adapter-postgres";
import {
  ARCHIVE_EXCLUDED,
  ARCHIVE_FORMAT,
  ARCHIVE_KINDS,
  ARCHIVE_VERSION,
  ArchiveChecker,
  archivedEpochKeys,
  checkManifest,
  derivePetition,
  encodeRecord,
  recordFile,
  sealManifest,
  type ArchiveKind,
  type ArchiveManifest,
  type ArchiveProblem,
  type ArchiveRawEntry,
  type ArchiveRecordEntry,
  type ArchiveRecords,
} from "@petitions/core/archive";
import { utf8, toHex } from "@petitions/crypto/primitives";
import {
  KEY_PURPOSES,
  keySealLabel,
  purgeRestoredPetitions,
  restoreRecords,
  type ArchiveStore,
  type TicketKeyRow,
} from "@petitions/core";
import {
  absentPlugin,
  ArchiveRefused,
  deletedIdentifiersReusable,
  makeArchiveDirectory,
  missingPlugins,
  problemLine,
  readKind,
  verifyRecordFile,
  readRecordFile,
  recordCount,
  refuseInsideWorkingTree,
  skippedModuleDataNote,
  skippedPluginNote,
  missingModuleData,
  uncoveredProblem,
  writeArchiveFile,
  writeLines,
  writeRecordFile,
  type ImportOptions,
  type RescueCounts,
} from "./archive-files.ts";

// The refusals every caller of the archive commands catches.
export { ArchiveRefused } from "./archive-files.ts";
import type { PluginArchive, ServerPlugin, UnloadedPlugin } from "../plugins.ts";
import { createSecretBox } from "../security/secret-box.ts";

type ArchivePlugins = ReadonlyMap<string, PluginArchive>;

function archivePlugins(plugins: readonly ServerPlugin[] = []): ArchivePlugins {
  return new Map(plugins.flatMap(({ id, archive }) => (archive ? [[id, archive] as const] : [])));
}

/** What to do with an archive that fails verification, the same in every refusal. */
const recoverAdvice =
  "Use an undamaged copy, or, when there is none, import into an empty database with --recover to restore the part that verifies";

/** How many records an archive's core and module files hold together. */
export const archiveRecordCount = (manifest: ArchiveManifest) =>
  recordCount(manifest.records) +
  Object.values(manifest.plugins).reduce((sum, entries) => sum + recordCount(entries), 0);

const pluginFile = (id: string, kind: string) => `records/plugins/${id}/${kind}.ndjson.gz`;
const rawFile = (table: string) => `raw/${table}.ndjson.gz`;

/** Keyed fingerprint of SERVER_SECRET: equal secrets give equal values, and the secret cannot be read from it. */
async function secretFingerprint(secret: Uint8Array): Promise<string> {
  const box = await createSecretBox(secret);
  return toHex(await box.mac("instance-archive-fingerprint", utf8(ARCHIVE_FORMAT)));
}

interface ExportResult {
  manifest: ArchiveManifest;
  /** Coherence findings in the exported records. */
  findings: string[];
  /** Tables holding rows that no part of the archive carries (`uncoveredTables`): the export is incomplete. */
  uncovered: string[];
  /** Main records a scratch node: intake acknowledged there and not yet published is not in the archive. */
  scratchIntake: boolean;
}

/** One line naming each configured module and whether its data travels in the archive. */
export function moduleStatus(plugins: readonly ServerPlugin[] = []): string {
  if (!plugins.length) return "modules: none configured (SERVER_PLUGINS is empty)";
  const status = ({ id, archive }: ServerPlugin) =>
    `${id} (${archive ? "archived" : "not archived: no archive support, back up its data separately"})`;
  return `modules: ${plugins.map(status).join(", ")}`;
}

/** Tables holding rows that neither the core archive nor a configured module's archive accounts for. */
export async function uncoveredTables(sql: SqlQueries, plugins: readonly ServerPlugin[] = []): Promise<string[]> {
  const declared = [...archivePlugins(plugins).values()].flatMap((archive) => archive.tables);
  return (await unaccountedTables(sql, declared)).filter(({ holdsRows }) => holdsRows).map(({ table }) => table);
}

/** What uncovered tables mean and what to do about them. */
export const uncoveredWarning = (tables: readonly string[]) =>
  `WARNING: ${tables.length === 1 ? "table" : "tables"} ${tables.join(", ")} ${tables.length === 1 ? "holds" : "hold"} rows that this archive does not carry as records (export copies them raw, and import does not restore them). ` +
  "They are most likely a deployment module's: set SERVER_PLUGINS in this command's environment as the running server has it, and export again. " +
  "A configured module without archive support (see the modules line) must be backed up separately.";

/** Export reads main only; while scratch is in use, what that may leave out, and how to make sure it does not. */
export const scratchIntakeNote =
  "note: scratch may hold acknowledged signatures not yet published; drain before a move (see docs/instance-export-import.md)";

type ExportOptions = {
  secret?: Uint8Array | undefined;
  now?: () => Date;
  log?: (line: string) => void;
  plugins?: readonly ServerPlugin[];
  /** Configured modules that did not load: each is a problem, and its tables, carried by no part, are copied raw. */
  unloaded?: readonly UnloadedPlugin[];
  /** The exporting release, as `PETITIONS_RELEASE` names it. */
  release?: string | undefined;
};

const IN_PLACE_STAGING = ".partial-";

/**
 * Writes into a staging directory and moves the archive into place only when every file is written. An existing
 * empty directory (a volume's mount point) is filled in place, with `manifest.json` moved last.
 */
export async function exportInstance(sql: Sql, directory: string, options: ExportOptions = {}): Promise<ExportResult> {
  const refused = (entries: readonly string[] = []) =>
    new ArchiveRefused(
      entries.length && entries.every((entry) => entry.startsWith(IN_PLACE_STAGING))
        ? `${directory} holds an export that is still running or was interrupted (${entries.join(", ")}). If no export is running, delete it; or give a new or empty directory`
        : `${directory} already holds files; give a new or empty directory`,
    );
  const existing = await readdir(directory).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  });
  if (existing?.length) throw refused(existing);
  const inPlace = existing !== undefined;
  const parent = inPlace ? directory : dirname(directory);
  await refuseInsideWorkingTree(directory);
  if (!inPlace) await makeArchiveDirectory(parent);
  const staging = await mkdtemp(join(parent, inPlace ? IN_PLACE_STAGING : `.${basename(directory)}.partial-`));
  // Of two exports to one destination only one moves its files there; the other is refused.
  const claim = (from: string, to: string) =>
    rename(from, to).catch((error: unknown) => {
      const code = (error as { code?: unknown }).code;
      throw code === "ENOTEMPTY" || code === "EEXIST" ? refused() : error;
    });
  const moved: string[] = [];
  try {
    const result = await writeArchive(sql, staging, options);
    await giveToOwnerOf(staging, parent);
    if (inPlace) {
      const directories = (await readdir(staging)).filter((name) => name !== "manifest.json");
      for (const name of [...directories, "manifest.json"]) {
        await claim(join(staging, name), join(directory, name));
        moved.push(join(directory, name));
      }
      await rm(staging, { recursive: true, force: true });
    } else {
      await claim(staging, directory);
    }
    return result;
  } catch (error) {
    await Promise.allSettled([...moved, staging].map((path) => rm(path, { recursive: true, force: true })));
    throw error;
  }
}

/**
 * Run as root, hands every file and directory under `path` to the owner of
 * `owner`, the directory the archive is written into, so that user can read and delete it. Modes stay private.
 */
async function giveToOwnerOf(path: string, owner: string): Promise<void> {
  if (process.getuid?.() !== 0) return;
  const { uid, gid } = await stat(owner);
  for (const entry of [".", ...(await readdir(path, { recursive: true }))]) await chown(join(path, entry), uid, gid);
}

/** How a database's applied migrations differ from this release's. */
function migrationDifferences(applied: readonly string[]): string[] {
  const release = releaseMigrations();
  return [
    ...release.filter((name) => !applied.includes(name)).map((name) => `${name} is not applied`),
    ...applied.filter((name) => !release.includes(name)).map((name) => `${name} is not this release's`),
  ];
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Exports each part in its own savepoint of the snapshot, so a failed query becomes a recorded problem and the export
 * goes on. The tables of kinds with a problem, and of kinds no part carries, are copied raw. Only a record file that
 * cannot be written stops it.
 */
async function writeArchive(sql: Sql, directory: string, options: ExportOptions): Promise<ExportResult> {
  const log = options.log ?? (() => {});
  await makeArchiveDirectory(join(directory, "records"));
  const checker = new ArchiveChecker();
  const records = {} as ArchiveManifest["records"];
  const plugins: ArchiveManifest["plugins"] = {};
  const epochKeys: ArchiveManifest["epochKeys"] = [];
  const raw: Record<string, ArchiveRawEntry> = {};
  const problems: ArchiveProblem[] = (options.unloaded ?? []).map(({ url, reason }) => ({
    scope: "module",
    part: url,
    reason,
  }));
  let highestBlob = 0;
  const { migrations, blobRevision, uncovered, scratchIntake, stored } = await withSnapshot(
    sql,
    async (_archive, snapshot) => {
      const step = async <T>(part: string, read: (sql: SqlQueries) => Promise<T>): Promise<T | undefined> => {
        try {
          return (await snapshot.savepoint(read)) as T;
        } catch (error) {
          problems.push({ scope: "step", part, reason: messageOf(error) });
          return undefined;
        }
      };
      const failedTables = new Set<string>();
      const writeKind = async (
        part: string,
        file: string,
        tables: readonly string[],
        read: (sql: SqlQueries, onBadRow: (error: unknown) => void) => AsyncIterable<unknown>,
      ) => {
        const skipped = new Map<string, number>();
        const onBadRow = (error: unknown) => {
          const reason = messageOf(error);
          skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
        };
        // A read that stops part way keeps the records read before it, and its savepoint rolls back so the snapshot
        // stays usable for the next part.
        let stop: { reason: string } | undefined;
        async function* untilStopped() {
          try {
            yield* read(snapshot, onBadRow);
          } catch (error) {
            stop = { reason: messageOf(error) };
          }
        }
        await snapshot.unsafe("savepoint archive_part");
        const entry = await writeRecordFile(directory, file, untilStopped(), onBadRow);
        await snapshot.unsafe(stop ? "rollback to savepoint archive_part" : "release savepoint archive_part");
        if (stop) problems.push({ scope: "kind", part, reason: stop.reason, written: entry.count });
        for (const [reason, count] of skipped) problems.push({ scope: "kind", part, reason, skipped: count });
        if (problems.some((problem) => problem.part === part)) for (const table of tables) failedTables.add(table);
        log(`${part}: ${entry.count} records`);
        return entry;
      };

      const petitions: ArchiveRecords["petition"][] = [];
      for (const kind of ARCHIVE_KINDS)
        records[kind] = await writeKind(
          kind,
          recordFile(kind),
          ARCHIVE_KIND_TABLES[kind],
          async function* (savepoint, onBadRow) {
            for await (const record of archiveQueries(savepoint).read(kind, onBadRow)) {
              await checker.record(kind, record);
              if (kind === "petition") petitions.push(record as ArchiveRecords["petition"]);
              if (kind === "blob") highestBlob = Math.max(highestBlob, (record as ArchiveRecords["blob"]).revision);
              if (kind === "ticketEpoch") epochKeys.push(archivedEpochKeys(record as ArchiveRecords["ticketEpoch"]));
              yield record;
            }
          },
        );
      for (const [id, plugin] of archivePlugins(options.plugins)) {
        await makeArchiveDirectory(join(directory, "records", "plugins", id));
        const entries: Record<string, ArchiveRecordEntry> = {};
        for (const kind of plugin.kinds)
          entries[kind] = await writeKind(`${id}/${kind}`, pluginFile(id, kind), plugin.tables, (savepoint) =>
            plugin.read(savepoint, kind),
          );
        plugins[id] = entries;
      }
      const stored = await step("stored petitions", (savepoint) => checkStoredPetitions(savepoint, petitions, checker));
      const registry = await step("scratch registry", readScratchShards);
      const migrations = await step("migrations", appliedMigrations);
      const differences = migrations ? migrationDifferences(migrations) : [];
      if (differences.length)
        problems.push({
          scope: "step",
          part: "migrations",
          reason: `the database's migrations differ from this release's, so its tables may not read as this release reads them (${differences.join(", ")})`,
        });
      const blobRevision = await step("blob revision", (savepoint) => archiveQueries(savepoint).blobRevision());
      const uncovered =
        (await step("uncovered tables", (savepoint) => uncoveredTables(savepoint, options.plugins))) ?? [];
      problems.push(...uncovered.map(uncoveredProblem));
      const rawTables = new Set([...failedTables, ...uncovered]);
      if (rawTables.size) await makeArchiveDirectory(join(directory, "raw"));
      for (const table of rawTables) {
        const entry = await step(`raw ${table}`, async (savepoint) => {
          const { columns, rows } = await rawTable(savepoint, table);
          return { ...(await writeLines(directory, rawFile(table), rows)), columns };
        });
        if (entry) raw[table] = entry;
      }
      return {
        migrations: migrations ?? [],
        // Unread, the sequence is at least the highest revision a blob holds, so a restore never reissues one.
        blobRevision: blobRevision ?? highestBlob,
        uncovered,
        scratchIntake: registry !== undefined && registry.length > 0,
        stored: stored ?? [],
      };
    },
  );
  const findings = [...checker.finish(), ...stored];
  const manifest = await sealManifest({
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    createdAt: (options.now?.() ?? new Date()).toISOString(),
    migrations,
    records,
    plugins,
    blobRevision,
    epochKeys,
    excluded: [...ARCHIVE_EXCLUDED],
    serverSecretFingerprint: options.secret ? await secretFingerprint(options.secret) : null,
    ...(options.release ? { release: options.release } : {}),
    problems,
    raw,
  });
  await writeArchiveFile(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, findings, uncovered, scratchIntake };
}

/** The manifest of the archive in `directory`. Throws `ArchiveRefused` when it is missing, unsound or of another version. */
export async function readManifest(directory: string): Promise<ArchiveManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  } catch {
    throw new ArchiveRefused(
      `${directory} has no readable manifest.json. Give the directory instance:export wrote (manifest.json beside records/); --recover needs that manifest too`,
    );
  }
  // Said on its own: an intact archive of another version is not a damaged one, and no copy of it would do.
  const { format, version } = Object(parsed) as Partial<ArchiveManifest>;
  if (format === ARCHIVE_FORMAT && version !== ARCHIVE_VERSION)
    throw new ArchiveRefused(
      `the archive is format version ${String(version)} and this release reads only version ${ARCHIVE_VERSION}. There is no upgrade, and --recover does not read it either: import it with a release that reads version ${String(version)}`,
    );
  const findings = await checkManifest(parsed);
  if (findings.length)
    throw new ArchiveRefused(
      "the archive's manifest is not sound. Use a copy whose manifest.json is intact: --recover needs a sound manifest, and the files' hashes are checked against it",
      findings,
    );
  return parsed as ArchiveManifest;
}

/** A file that fails its hash, size, count or gzip: the archive is damaged, and the refusal says what to do. */
async function damaged<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw error instanceof ArchiveRefused
      ? new ArchiveRefused(`the archive is damaged: ${error.message}. ${recoverAdvice}`, [], { recoverable: true })
      : error;
  }
}

/**
 * Checks an archive on its own: manifest, every file's hash and count, and core record coherence. A module's file
 * that fails is refused unless `skipDamaged` accepts that module. Log entries this release cannot read are counted
 * apart from the findings.
 */
export async function verifyArchive(
  directory: string,
  skipDamaged: (id: string) => boolean = () => false,
): Promise<{ manifest: ArchiveManifest; findings: string[]; damagedPlugins: string[]; unreadableLog: number }> {
  const manifest = await readManifest(directory);
  const checker = new ArchiveChecker();
  for (const kind of ARCHIVE_KINDS)
    await damaged(async () => {
      for await (const record of readKind(directory, manifest, kind)) await checker.record(kind, record);
    });
  const damagedPlugins: string[] = [];
  for (const [id, entries] of Object.entries(manifest.plugins)) {
    try {
      // Plugin-specific validation runs in restore, after these files have verified.
      for (const entry of Object.values(entries)) await verifyRecordFile(directory, entry);
    } catch (error) {
      if (!(error instanceof ArchiveRefused) || !skipDamaged(id)) return damaged(() => Promise.reject(error));
      damagedPlugins.push(id);
    }
  }
  checker.finish();
  checker.compareManifest(manifest);
  return { manifest, findings: checker.findings, damagedPlugins, unreadableLog: checker.unreadable.length };
}

async function checkStoredPetitions(
  sql: SqlQueries,
  records: readonly ArchiveRecords["petition"][],
  checker: ArchiveChecker,
): Promise<string[]> {
  const storage = createTransactionStorage(sql);
  const fields = [
    "id",
    "currentVersionHash",
    "authorAccountId",
    "petitionPublicKey",
    "eligibleGroup",
    "guestSignatures",
    "locale",
    "title",
    "summary",
    "recipient",
    "adhesionDays",
    "reopenAllowed",
  ] as const;
  const findings: string[] = [];
  for (const record of records) {
    // The archive checker reports malformed documents and their evidence separately.
    const derived = await derivePetition(record).catch(() => undefined);
    if (!derived) continue;
    const stored = await storage.getPetition(record.id);
    const version = await storage.getPetitionVersion(record.id);
    if (
      !stored ||
      !version ||
      fields.some((field) => !isDeepStrictEqual(encodeRecord(stored[field]), encodeRecord(derived.petition[field]))) ||
      toHex(version.versionHash) !== toHex(derived.version.versionHash)
    )
      findings.push(`petition ${record.id}: stored petition fields differ from the signed document`);
    if (stored && !isDeepStrictEqual(stored.moderation, checker.moderationFor(record.id)))
      findings.push(`petition ${record.id}: stored moderation differs from its recorded actions`);
  }
  return findings;
}

async function checkDatabase(
  archive: ArchiveStore,
  sql: SqlQueries,
  plugins: ArchivePlugins,
  manifest?: ArchiveManifest,
): Promise<string[]> {
  const checker = new ArchiveChecker();
  const petitions: ArchiveRecords["petition"][] = [];
  for (const kind of ARCHIVE_KINDS) {
    for await (const record of archive.read(kind)) {
      await checker.record(kind, record);
      if (kind === "petition") petitions.push(record as ArchiveRecords["petition"]);
    }
  }
  checker.finish();
  if (manifest) checker.compareManifest(manifest);
  const findings = [...checker.findings, ...(await checkStoredPetitions(sql, petitions, checker))];
  if (manifest && (await archive.blobRevision()) < manifest.blobRevision)
    findings.push("the restored blob revision is behind the archive");
  for (const [id, plugin] of plugins) {
    for (const kind of plugin.kinds) {
      let count = 0;
      for await (const record of plugin.read(sql, kind)) {
        encodeRecord(record);
        count++;
      }
      const expected = (manifest && pluginEntry(manifest, id, kind)?.count) || 0;
      if (manifest && count !== expected)
        findings.push(`${id}/${kind}: found ${count} records, the manifest says ${expected}`);
    }
  }
  return findings;
}

export async function verifyDatabase(sql: Sql, plugins: readonly ServerPlugin[] = []): Promise<string[]> {
  return withSnapshot(sql, (archive, snapshot) => checkDatabase(archive, snapshot, archivePlugins(plugins)));
}

export interface ImportResult {
  /** The records restored, or for a dry run those it would restore. */
  rows: number;
  notes: string[];
  /** Under --recover, what the rescue options kept and added. */
  rescued?: RescueCounts;
}

const targetHoldsData = (recover = false) =>
  new ArchiveRefused(
    recover
      ? "the target already holds data. --recover imports only into an empty target: create a new, empty database and import into it"
      : "the target already holds data. Import into a new, empty database before the first start, or pass --replace to empty these tables first",
  );

async function targetIsUsed(archive: ArchiveStore, sql: SqlQueries, plugins: ArchivePlugins): Promise<boolean> {
  if (await archive.holdsData()) return true;
  for (const plugin of plugins.values()) if (await plugin.holdsData(sql)) return true;
  return false;
}

const secretChangeNotes = [
  "SERVER_SECRET differs. Ticket private keys will be re-sealed under the new secret.",
  `Deleted-account tombstones will be dropped. ${deletedIdentifiersReusable}`,
  "Guest receipts saved in browsers will stop opening. Those guests lose the saved secret that withdraws their signature.",
  "Sessions will end and unredeemed email links will stop working.",
];

/** Whether the archive was sealed under this instance's secret; refuses a secret that cannot open it. */
async function sameSecret(manifest: ArchiveManifest, { secret, oldSecret }: ImportOptions): Promise<boolean> {
  const fingerprint = manifest.serverSecretFingerprint;
  if (fingerprint === (await secretFingerprint(secret))) return true;
  if (fingerprint !== null) {
    if (!oldSecret)
      throw new ArchiveRefused(
        "this instance's SERVER_SECRET is not the one the archive was exported under: use the same secret, or give the old one (OLD_SERVER_SECRET / --old-secret-file) to re-seal the ticket keys",
      );
    if ((await secretFingerprint(oldSecret)) !== fingerprint)
      throw new ArchiveRefused(
        "the old SERVER_SECRET given is not the one the archive was exported under: give the SERVER_SECRET of the instance that exported it, or import with that secret unchanged",
      );
  }
  return false;
}

async function prepareTicketKeys(
  directory: string,
  manifest: ArchiveManifest,
  options: ImportOptions,
): Promise<Map<string, TicketKeyRow> | undefined> {
  if (await sameSecret(manifest, options)) return undefined;
  const { secret, oldSecret } = options;
  // Without a fingerprint the keys are opened with the old secret when one is given, else with this one.
  const sourceBox = await createSecretBox(oldSecret ?? secret);
  const targetBox = oldSecret ? await createSecretBox(secret) : undefined;
  const epochs = new Map<string, TicketKeyRow>();
  for await (const row of readKind(directory, manifest, "ticketEpoch")) {
    const resealed = { ...row, keys: { ...row.keys } };
    for (const purpose of KEY_PURPOSES) {
      const sealed = row.keys[purpose].privateKeySealed;
      if (!sealed) continue;
      const label = keySealLabel(purpose, row.epochId);
      const opened = await sourceBox.open(sealed, label).catch(() => {
        throw new ArchiveRefused(
          oldSecret
            ? "the old SERVER_SECRET does not open the archive's ticket keys"
            : "SERVER_SECRET does not open the archive's ticket keys. Use the secret of the exported instance, or give it as the old one (OLD_SERVER_SECRET / --old-secret-file). This archive records no fingerprint.",
        );
      });
      try {
        if (targetBox)
          resealed.keys[purpose] = { ...row.keys[purpose], privateKeySealed: await targetBox.seal(opened, label) };
      } finally {
        opened.fill(0);
      }
    }
    if (targetBox) epochs.set(row.epochId, resealed);
  }
  return targetBox ? epochs : undefined;
}

/** The archived modules that cannot be restored here, with why; refused unless --skip-missing-plugins. */
function unconfiguredPlugins(manifest: ArchiveManifest, plugins: ArchivePlugins, options: ImportOptions) {
  const skipped = Object.entries(manifest.plugins)
    .filter(([id]) => !plugins.has(id))
    .map(([id, entries]) => ({ id, count: recordCount(entries), problem: absentPlugin(id, options.plugins) }));
  if (!options.skipMissingPlugins)
    for (const [problem, remedy] of [
      ["not configured here", "Configure them in SERVER_PLUGINS"],
      ["configured here without archive support", "Configure the version of them that exported the archive"],
    ] as const) {
      const ids = skipped.filter((plugin) => plugin.problem === problem).map(({ id }) => id);
      if (ids.length) throw missingPlugins(ids, `are ${problem}`, remedy);
    }
  for (const [id, entries] of Object.entries(manifest.plugins)) {
    const plugin = plugins.get(id);
    for (const kind of plugin ? Object.keys(entries) : [])
      if (!plugin!.kinds.includes(kind))
        throw new ArchiveRefused(
          `plugin ${id} does not restore archive kind ${kind}. The archive was exported by another version of this module: configure the version that exported it, or leave ${id} out of SERVER_PLUGINS and import with --skip-missing-plugins, without its records`,
        );
  }
  return skipped;
}

/** Restores the part of a damaged archive that verifies; the cheap refusals come before anything is staged. */
async function recoverArchive(sql: Sql, directory: string, options: ImportOptions): Promise<ImportResult> {
  if (options.replace)
    throw new ArchiveRefused(
      "--recover requires an empty target and cannot be combined with --replace: import into a new, empty database",
    );
  const manifest = await readManifest(directory);
  const plugins = archivePlugins(options.plugins);
  unconfiguredPlugins(manifest, plugins, options);
  await sameSecret(manifest, options);
  if (await targetIsUsed(archiveQueries(sql), sql, plugins)) throw targetHoldsData(true);
  const { withRecoveredArchive } = await import("./archive-recovery.ts");
  // A dry run goes through the same import of the recovered copy, which stops before writing.
  return withRecoveredArchive(directory, manifest, plugins, options, async (recovered, omissions, rescued) => {
    const result = await importArchive(sql, recovered, { ...options, recover: false });
    return { ...result, notes: [...omissions, ...result.notes], rescued };
  });
}

/**
 * Restores the archive in `directory` into `sql`'s database, or with `options.recover` what it still holds. Throws
 * `ArchiveRefused` for an archive that is incoherent, damaged or not whole, and for a database that already holds
 * data (unless `options.replace`).
 */
export async function importArchive(sql: Sql, directory: string, options: ImportOptions): Promise<ImportResult> {
  if (options.recover) return recoverArchive(sql, directory, options);
  const log = options.log ?? (() => {});
  const plugins = archivePlugins(options.plugins);
  // A module that cannot be restored here is refused below, or skipped: its damaged file costs nothing more.
  const { manifest, findings, damagedPlugins, unreadableLog } = await verifyArchive(
    directory,
    (id) => !plugins.has(id),
  );
  const problems = manifest.problems ?? [];
  const skippedModuleData = options.skipMissingPlugins ? problems.filter(missingModuleData) : [];
  const blocking = problems.filter((problem) => !skippedModuleData.includes(problem));
  if (blocking.length)
    throw new ArchiveRefused(
      `the export that wrote this archive could not save everything (listed below), so it is not a whole copy of the instance; nothing was imported. Import it with --recover into a new, empty database to restore what it holds, and keep the archive${blocking.every(missingModuleData) ? ". When only modules' data is missing, --skip-missing-plugins imports the rest without it" : ""}`,
      blocking.map(problemLine),
      { recoverable: true },
    );
  if (findings.length)
    throw new ArchiveRefused(`the archive is not coherent; nothing was imported. ${recoverAdvice}`, findings, {
      recoverable: true,
    });
  if (unreadableLog)
    throw new ArchiveRefused(
      `${unreadableLog} log entries chain, but this release cannot read them; nothing was imported. Import the archive with --recover --rescue log into a new, empty database to keep them unread, and keep the archive`,
      [],
      { recoverable: true },
    );
  log(`archive verified (${archiveRecordCount(manifest)} records)`);

  const resealed = await prepareTicketKeys(directory, manifest, options);
  const rawTables = Object.keys(manifest.raw ?? {});
  const notes = [
    ...skippedModuleData.map(skippedModuleDataNote),
    ...(resealed ? secretChangeNotes : []),
    ...(rawTables.length
      ? [
          `Not restored: ${rawTables.join(", ")}, which the archive holds only as a raw copy (raw/). docs/instance-export-import.md shows how to restore a raw table by hand.`,
        ]
      : []),
  ];
  for (const note of notes) log(note);

  const unconfigured = unconfiguredPlugins(manifest, plugins, options);
  for (const skipped of unconfigured) {
    const note = skippedPluginNote(
      skipped,
      damagedPlugins.includes(skipped.id) ? `${skipped.problem}; its files also failed verification` : skipped.problem,
    );
    notes.push(note);
    log(note);
  }
  if (!options.replace && (await targetIsUsed(archiveQueries(sql), sql, plugins))) throw targetHoldsData();
  if (options.dryRun)
    return {
      rows:
        archiveRecordCount(manifest) -
        unconfigured.reduce((sum, { count }) => sum + count, 0) -
        (resealed ? countOf(manifest, DROPPED_WITH_SECRET) : 0),
      notes,
    };
  if (options.migrate) {
    const applied = await appliedMigrationsOrNone(sql);
    if (releaseMigrations().some((name) => !applied.includes(name))) await migrate(sql);
    for (const plugin of plugins.values()) await plugin.migrate(sql);
  }

  const rows = await restoreArchive(sql, directory, manifest, options, plugins, resealed);
  return { rows, notes };
}

/** What a changed secret leaves behind: the deleted accounts' tombstones hold values only the old secret opens. */
const DROPPED_WITH_SECRET: ReadonlySet<ArchiveKind> = new Set(["deletedAccount"]);
const countOf = (manifest: ArchiveManifest, kinds: ReadonlySet<ArchiveKind>) =>
  [...kinds].reduce((sum, kind) => sum + manifest.records[kind].count, 0);

function pluginEntry(manifest: ArchiveManifest, id: string, kind: string): ArchiveRecordEntry | undefined {
  if (!Object.hasOwn(manifest.plugins, id)) return undefined;
  const entries = manifest.plugins[id]!;
  return Object.hasOwn(entries, kind) ? entries[kind] : undefined;
}

async function restoreArchive(
  sql: Sql,
  directory: string,
  manifest: ArchiveManifest,
  options: ImportOptions,
  plugins: ArchivePlugins,
  resealed: ReadonlyMap<string, TicketKeyRow> | undefined,
): Promise<number> {
  return sql.begin(async (tx) => {
    await lockArchive(tx);
    const archive = archiveQueries(tx);
    if (options.replace) {
      await archive.clear([...plugins.values()].flatMap((plugin) => plugin.emptied));
    } else if (await targetIsUsed(archive, tx, plugins)) {
      throw targetHoldsData();
    }
    const storage = createTransactionStorage(tx);
    await archive.advanceBlobRevisions(manifest.blobRevision);
    let total = 0;
    for (const kind of ARCHIVE_KINDS) {
      async function* records() {
        for await (const record of readKind(directory, manifest, kind)) {
          if (!resealed) yield record;
          else if (kind === "ticketEpoch") yield resealed.get((record as TicketKeyRow).epochId)!;
          else if (!DROPPED_WITH_SECRET.has(kind)) yield record;
        }
      }
      const written = await restoreRecords(storage, archive, kind, records());
      total += written;
      options.log?.(`${kind}: ${written} records`);
    }
    await purgeRestoredPetitions(storage, archive.read("petition"));

    for (const [id, plugin] of plugins) {
      for (const kind of plugin.kinds) {
        const entry = pluginEntry(manifest, id, kind);
        if (!entry) continue;
        // The database check below recounts what the module restored.
        const records = readRecordFile(directory, entry, (value) => value);
        try {
          await plugin.restore(tx, kind, records).catch((error: unknown) => {
            throw error instanceof ArchiveRefused ? new ArchiveRefused(`plugin ${id}: ${error.message}`) : error;
          });
        } finally {
          await records.return(undefined);
        }
        total += entry.count;
        options.log?.(`${id}/${kind}: ${entry.count} records`);
      }
    }
    const expected = resealed
      ? {
          ...manifest,
          records: {
            ...manifest.records,
            ...Object.fromEntries(
              [...DROPPED_WITH_SECRET].map((kind) => [kind, { ...manifest.records[kind], count: 0 }]),
            ),
          },
        }
      : manifest;
    const findings = await checkDatabase(archive, tx, plugins, expected);
    if (findings.length) throw new ArchiveRefused("the imported data failed its checks; rolled back", findings);
    return total;
  });
}
