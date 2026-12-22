// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Builds a private, disposable archive of coherent records for the regular importer to verify again. A log
 * entry this release cannot read is left out, which cuts the log there, unless `--rescue log` keeps it unread.
 */
import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  ARCHIVE_KINDS,
  ArchiveChecker,
  archivedEpochKeys,
  decodeEntry,
  decodeRecord,
  deriveLogHash,
  sealManifest,
  type ArchiveEntry,
  type ArchiveKind,
  type ArchiveManifest,
  type ArchiveRecordEntry,
  type ArchiveRecords,
} from "@petitions/core/archive";
import {
  closeFactsFor,
  dayIn,
  KEY_PURPOSES,
  keyAnnouncements,
  MEMBERS_GROUP,
  keyName,
  readTransparency,
  siteTimeZone,
  transitionRecord,
  transparencyBody,
  type Announcement,
  type LogEntry,
  type TransparencyPayloads,
} from "@petitions/core";
import { canonicalize, GENESIS_HASH, toHex } from "@petitions/crypto";
import {
  ArchiveRefused,
  absentPlugin,
  deletedIdentifiersReusable,
  makeArchiveDirectory,
  missingPlugins,
  problemLine,
  readKind,
  readRecordFile,
  recordCount,
  RESCUE_NAMES,
  RESCUES,
  refuseInsideWorkingTree,
  skippedPluginNote,
  writeArchiveFile,
  writeRecordFile,
  type ImportOptions,
  type RescueCounts,
  type RescueName,
} from "./archive-files.ts";
import { PLUGIN_RECORD_OWNERS, type PluginArchive, type PluginRecordOwner } from "../plugins.ts";

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown) => (value && typeof value === "object" ? (value as Fields) : undefined);
async function* empty(): AsyncGenerator<never> {}
async function* listed(...values: unknown[]) {
  yield* values;
}
const identity = (value: unknown) => value;

/** How an owner's key is read from a record of its kind (each owner is the core kind of that name). */
const changeKey = (petitionId: unknown, seq: unknown) =>
  typeof petitionId === "string" && (typeof seq === "number" || typeof seq === "string")
    ? `${petitionId}/${seq}`
    : undefined;
function ownerKey(owner: PluginRecordOwner, row: Fields | undefined): string | undefined {
  if (owner === "petitionChange") return changeKey(row?.["petitionId"], row?.["seq"]);
  return typeof row?.["id"] === "string" ? row["id"] : undefined;
}
const ownerOf = (kind: ArchiveKind) => (PLUGIN_RECORD_OWNERS.includes(kind) ? (kind as PluginRecordOwner) : undefined);

/**
 * What restoring an epoch without its private keys stops from now on, in one sentence: signing while it issues,
 * and what was issued in it while it redeems. Nothing once its redemption has ended.
 */
function lostKeysCost(issueUntil: Date, redeemUntil: Date, next: string) {
  const now = Date.now();
  if (issueUntil.getTime() > now)
    return ` What was already issued in this epoch can no longer be used, and member and guest signing that needs a ticket of it is unavailable until ${issueUntil.toISOString()}, ${next}.`;
  if (redeemUntil.getTime() > now)
    return ` Tickets, admissions and allowances already issued in it can no longer be used, though they could have been until ${redeemUntil.toISOString()}.`;
  return "";
}

/** Replaces a staged file with `records`, written beside it first. */
async function rewrite(staged: string, entry: ArchiveRecordEntry, records: AsyncIterable<unknown>) {
  const next = await writeRecordFile(staged, `${entry.file}.next`, records);
  await rename(join(staged, next.file), join(staged, entry.file));
  return { ...next, file: entry.file };
}

const heldBack = {
  moderation: "its moderation history could not be verified, so it could reappear after being hidden or removed",
  withdrawal: "its withdrawal notices could not be verified, so a withdrawn signature would be delivered",
};

/** Why an epoch is restored ended. */
const epochEnded = {
  spent: "its spent records could not all be verified, and a ticket must never be usable twice",
  keyCopy: "the log does not announce its keys, which stand on the archive's copy of them alone (--rescue epochs)",
};

class Recovery {
  readonly notes: string[] = [];
  /** Petitions kept out, with why, because a record that restricts them was lost. */
  private readonly petitions = new Map<string, string>();
  private allPetitions: string | undefined;
  private submittedPetitions = false;
  /** Epochs restored as ended, with why. */
  private readonly epochs = new Map<string, string>();
  private allEpochs = false;
  private readonly omittedOwners: Record<PluginRecordOwner, Set<string>> = {
    account: new Set(),
    petition: new Set(),
    petitionChange: new Set(),
  };
  private readonly unreadableOwners = new Set<PluginRecordOwner>();
  /** How many transparency log entries remain, when the log was cut, and why when the cause is plain. */
  private logKept: number | undefined;
  private logCause: string | undefined;
  /** Per petition, the first signature log entry left out; `undefined` when an entry's petition could not be read. */
  private readonly signatureLogs = new Map<string | undefined, number>();
  private tombstones = false;

  /** Records that a record of `kind` was left out, and holds back what it protected. */
  omit(kind: ArchiveKind, value?: unknown) {
    const row = fieldsOf(value);
    const petitionId = typeof row?.["petitionId"] === "string" ? row["petitionId"] : undefined;
    const owner = ownerOf(kind);
    if (owner) {
      const key = ownerKey(owner, row);
      if (key) this.omittedOwners[owner].add(key);
      else this.unreadableOwners.add(owner);
    }
    if (kind === "signatureLog") {
      const seq = typeof row?.["seq"] === "number" ? row["seq"] : 1;
      this.signatureLogs.set(petitionId, Math.min(this.signatureLogs.get(petitionId) ?? seq, seq));
    }
    if (kind === "deletedAccount") this.tombstones = true;
    if (kind === "moderationAction" || kind === "removal") {
      if (petitionId) this.holdBack(petitionId, heldBack.moderation);
      else this.allPetitions ??= heldBack.moderation;
    }
    if (kind === "withdrawalNotice") {
      if (petitionId) this.holdBack(petitionId, heldBack.withdrawal);
      else this.submittedPetitions = true;
    }
    if (kind === "spentTicket" || kind === "spentAdmission" || kind === "spentAllowance") {
      if (typeof row?.["epochId"] === "string") this.retire(row["epochId"], epochEnded.spent);
      else this.allEpochs = true;
    }
  }

  retire(epochId: string, reason: string) {
    if (!this.epochs.has(epochId)) this.epochs.set(epochId, reason);
  }

  private holdBack(petitionId: string, reason: string) {
    if (!this.petitions.has(petitionId)) this.petitions.set(petitionId, reason);
  }

  /** When a withdrawal notice could not be read at all, every petition with submissions stays out. */
  async holdBackSubmitted(staged: string, manifest: ArchiveManifest) {
    if (!this.submittedPetitions) return;
    for await (const submission of readRecordFile(staged, manifest.records.submission, identity))
      this.holdBack(String(fieldsOf(submission)?.["petitionId"]), heldBack.withdrawal);
  }

  /** Why a record stays out though it verifies, if it does. */
  heldBack(entry: ArchiveEntry, blobRevision: number): string | undefined {
    switch (entry.kind) {
      case "petition":
        return this.petitions.get(entry.record.id) ?? this.allPetitions;
      case "blob":
        return entry.record.revision > blobRevision ? "revision exceeds the archive sequence" : undefined;
      default:
        return undefined;
    }
  }

  /** Why an epoch is restored ended, if it is. */
  retirement(epochId: string) {
    return this.epochs.get(epochId) ?? (this.allEpochs ? epochEnded.spent : undefined);
  }

  get retiresAny() {
    return this.allEpochs || this.epochs.size > 0;
  }

  /** `entry` is the first log entry left out, `reason` why. */
  cutLog(kept: number, entry: unknown, reason: string) {
    if (this.logKept !== undefined && this.logKept <= kept) return;
    this.logKept = kept;
    // A group's roots are announced in the log: when the group's own records were lost, so is that entry.
    this.logCause =
      fieldsOf(entry)?.["kind"] === "group-roots"
        ? ` Entry ${kept + 1} announces membership roots whose group records were lost or do not match (${reason}), so the cut follows from lost group data.`
        : undefined;
  }

  /**
   * What the restored instance states differently from what monitors saw, once the records left out are known.
   * Under `restart`, a cut log is retired rather than continued under the same numbers.
   */
  closingNotes(restoredPetitions: ReadonlySet<string>, restart: boolean) {
    const notes: string[] = [];
    if (this.logKept !== undefined)
      notes.push(
        `The transparency log was cut after entry ${this.logKept}.${this.logCause ?? ""} Everything it recorded later is left out with it: petitions published later, later moderation of kept petitions (which keeps those petitions out), and ticket epochs announced later.${restart ? "" : " Later entries that monitors or mirrors already copied will be contradicted by the new entries this instance writes under the same numbers."}`,
      );
    const signatureLog = (where: string) =>
      `${where}: its public signature count restarts from the entries kept, and the entries this instance writes next reuse sequence numbers that monitors may already have copied, which they will see as a fork. The signatures themselves are kept and still reach the author.`;
    if (this.signatureLogs.has(undefined)) notes.push(signatureLog("Signature log entries were left out"));
    for (const [petitionId, seq] of this.signatureLogs)
      if (petitionId !== undefined && restoredPetitions.has(petitionId))
        notes.push(signatureLog(`The signature log of petition ${petitionId} was cut before entry ${seq}`));
    if (this.tombstones) notes.push(`Deleted-account tombstones were left out. ${deletedIdentifiersReusable}`);
    return notes;
  }

  /** Whether a plugin record's owner was left out. When an owner could not be read, any owner not restored is. */
  ownerLost(owner: PluginRecordOwner, key: string, restored: Record<PluginRecordOwner, ReadonlySet<string>>) {
    return this.unreadableOwners.has(owner) ? !restored[owner].has(key) : this.omittedOwners[owner].has(key);
  }
}

/** Stages the core records that verify, and returns the checker of the last pass, which left nothing out. */
async function recoverCore(
  source: string,
  staged: string,
  manifest: ArchiveManifest,
  recovery: Recovery,
  rescues: readonly RescueName[],
): Promise<ArchiveChecker> {
  // Stage independently verified files before interpreting references. If the file digest fails,
  // there is no record-level checksum to identify which otherwise plausible unsigned facts survived.
  for (const kind of ARCHIVE_KINDS) {
    const entry = manifest.records[kind];
    // Reported only once the file verifies: otherwise the whole file is, once.
    const invalid: string[] = [];
    async function* valid() {
      let index = 0;
      for await (const raw of readRecordFile(source, entry, identity)) {
        index++;
        try {
          yield decodeRecord(kind, raw);
        } catch {
          invalid.push(`${kind} record ${index} omitted: invalid record shape`);
          recovery.omit(kind, raw);
        }
      }
    }
    try {
      manifest.records[kind] = await writeRecordFile(staged, entry.file, valid());
      recovery.notes.push(...invalid);
    } catch (error) {
      // Only a source-file rejection permits salvage. Propagate disk, permission and output errors.
      if (!(error instanceof ArchiveRefused)) throw error;
      recovery.notes.push(`${kind}: all ${entry.count} records omitted; source file failed verification`);
      if (entry.count) recovery.omit(kind);
      manifest.records[kind] = await writeRecordFile(staged, entry.file, empty());
    }
  }
  await recovery.holdBackSubmitted(staged, manifest);

  // Check again after each removal. The checker may have observed a record on the pass that
  // rejected it, and later records must still verify when its evidence and references are gone.
  for (;;) {
    const rejected = new Map<ArchiveKind, Map<number, string>>();
    const reject = (kind: ArchiveKind, index: number, reason: string) => {
      let indices = rejected.get(kind);
      if (!indices) rejected.set(kind, (indices = new Map()));
      indices.set(index, reason);
    };
    // A lost retrieval leaves what it delivered stamped with its number. Clearing the stamp keeps the signature
    // and its withdrawal: the author's next export delivers them again rather than never.
    const unstamp = new Map<ArchiveKind, Set<number>>();
    const checker = new ArchiveChecker({
      onFinding: reject,
      onUnretrievedStamp: (kind, index) => {
        let indices = unstamp.get(kind);
        if (!indices) unstamp.set(kind, (indices = new Set()));
        indices.add(index);
      },
      publication: rescues.includes("petitions") ? "own-signature" : "logged",
      ...(rescues.includes("epochs") && { keyCopy: manifest.epochKeys }),
      groupRoots: rescues.includes("log") ? "commitments" : "logged",
    });
    for (const kind of ARCHIVE_KINDS) {
      let index = 0;
      for await (const entry of readRecordFile(staged, manifest.records[kind], (raw) => decodeEntry(kind, raw))) {
        index++;
        const held = recovery.heldBack(entry, manifest.blobRevision);
        if (held) reject(kind, index, held);
        await checker.record(kind, entry.record);
      }
    }
    checker.finish();
    if (!rescues.includes("log"))
      for (const index of checker.unreadable) reject("log", index, "this release cannot read its payload");
    for (const [kind, indices] of unstamp) {
      const entry = manifest.records[kind];
      async function* cleared() {
        let index = 0;
        for await (const raw of readRecordFile(staged, entry, identity)) {
          index++;
          yield indices.has(index) && !rejected.get(kind)?.has(index) ? { ...fieldsOf(raw), exportNo: null } : raw;
        }
      }
      manifest.records[kind] = await rewrite(staged, entry, cleared());
      recovery.notes.push(
        `${kind}: ${indices.size} records were delivered by a retrieval that was lost; they are kept unexported, so the author's next export delivers them again and may repeat some already received.`,
      );
    }
    if (!rejected.size && !unstamp.size) {
      recovery.notes.push(
        ...recovery.closingNotes(await ownerIds(staged, manifest, "petition"), rescues.includes("restart")),
      );
      return checker;
    }
    for (const [kind, indices] of rejected) {
      const entry = manifest.records[kind];
      async function* keep() {
        let index = 0;
        let chainBroken = false;
        for await (const raw of readRecordFile(staged, entry, identity)) {
          index++;
          const reason = indices.get(index);
          if (reason && kind === "log" && !chainBroken) {
            chainBroken = true;
            recovery.cutLog(index - 1, raw, reason);
          }
          if (reason || chainBroken) {
            recovery.omit(kind, raw);
            recovery.notes.push(`${kind} record ${index} omitted: ${reason ?? "follows an unverifiable log entry"}`);
          } else yield raw;
        }
      }
      manifest.records[kind] = await rewrite(staged, entry, keep());
    }
  }
}

/**
 * Rebuilds each ticket epoch whose key announcements the kept log holds but whose record was lost, from the
 * announcements and the manifest's copy of its keys. It is restored ended and without private keys.
 */
async function rebuildEpochs(staged: string, manifest: ArchiveManifest, recovery: Recovery) {
  const epochs: ArchiveRecords["ticketEpoch"][] = [];
  for await (const row of readKind(staged, manifest, "ticketEpoch")) epochs.push(row);
  const kept = new Set(epochs.map(({ epochId }) => epochId));
  /** Per lost epoch, the data of each key announcement the kept log holds, by its kind. */
  const announced = new Map<string, Map<string, Record<string, unknown>>>();
  const keyKinds = new Set<string>(KEY_PURPOSES.map(keyName));
  for (const kind of ["log", "queuedLog"] as const)
    for await (const entry of readKind(staged, manifest, kind)) {
      const body = readTransparency(entry);
      if (!body || !keyKinds.has(body.kind)) continue;
      const data = body.data as Record<string, unknown>;
      const epochId = data["epochId"];
      if (typeof epochId !== "string" || kept.has(epochId)) continue;
      let announcements = announced.get(epochId);
      if (!announcements) announced.set(epochId, (announcements = new Map()));
      announcements.set(body.kind, data);
    }
  const rebuilt: ArchiveRecords["ticketEpoch"][] = [];
  for (const [epochId, announcements] of announced) {
    const copy = manifest.epochKeys.find((keys) => keys.epochId === epochId);
    const ticket = announcements.get("ticket-key") as Partial<TransparencyPayloads["ticket-key"]> | undefined;
    let epoch: ArchiveRecords["ticketEpoch"] | undefined;
    try {
      epoch = decodeRecord("ticketEpoch", {
        epochId,
        issueFrom: ticket?.issueFrom,
        issueUntil: ticket?.issueUntil,
        redeemUntil: ticket?.redeemUntil,
        protocol: ticket?.protocol,
        destroyed: true,
        keys: Object.fromEntries(
          KEY_PURPOSES.map((purpose) => [
            purpose,
            { publicKeySpki: copy?.publicKeys[purpose], privateKeySealed: null },
          ]),
        ),
      });
    } catch {
      // Reported below: the announcements or the copy do not make a whole record.
    }
    // The epoch rebuilt must announce exactly what the log announced, as the checker requires.
    const verified =
      epoch &&
      (await keyAnnouncements(epoch)).every(
        ({ kind, data }) => canonicalize(announcements.get(kind) ?? null) === canonicalize(data),
      );
    if (epoch && verified) {
      rebuilt.push(epoch);
      continue;
    }
    const reason = !copy
      ? "the manifest holds no copy of its public keys"
      : announcements.size < KEY_PURPOSES.length
        ? "the log kept only some of its key announcements"
        : "the manifest's copy of its public keys does not match the log's announcements";
    recovery.notes.push(
      `Ticket epoch ${epochId} is left out, though the log announces its keys: ${reason}. If this instance runs during that epoch or the one before it, it announces new keys for the same epoch, and instance:verify then reports that epoch as announced twice.`,
    );
  }
  for (const epoch of rebuilt) {
    const next = rebuilt.some(({ issueFrom }) => issueFrom.getTime() === epoch.issueUntil.getTime());
    const cost = lostKeysCost(
      epoch.issueUntil,
      epoch.redeemUntil,
      next ? "and the next epoch is rebuilt the same way" : "when the next epoch starts with a fresh key",
    );
    recovery.notes.push(
      `Ticket epoch ${epoch.epochId} rebuilt as ended from its key announcements and the manifest's copy of its public keys; its private keys are lost.${cost}`,
    );
  }
  epochs.push(...rebuilt);
  epochs.sort((a, b) => a.issueFrom.getTime() - b.issueFrom.getTime());
  if (rebuilt.length)
    manifest.records.ticketEpoch = await rewrite(staged, manifest.records.ticketEpoch, listed(...epochs));
  manifest.epochKeys = epochs.map(archivedEpochKeys);
}

/**
 * Restores an epoch whose spending cannot be verified, or whose keys only the archive's copy confirms, as ended: the
 * state the app gives an epoch past redemption.
 */
async function retireEpochs(staged: string, manifest: ArchiveManifest, recovery: Recovery) {
  if (!recovery.retiresAny) return;
  async function* retired() {
    for await (const epoch of readKind(staged, manifest, "ticketEpoch")) {
      const reason = recovery.retirement(epoch.epochId);
      if (epoch.destroyed || !reason) {
        yield epoch;
        continue;
      }
      const cost = lostKeysCost(epoch.issueUntil, epoch.redeemUntil, "when the next epoch starts");
      recovery.notes.push(
        `Ticket epoch ${epoch.epochId} restored as ended, without its private keys: ${reason}.${cost}`,
      );
      yield {
        ...epoch,
        destroyed: true,
        keys: Object.fromEntries(
          KEY_PURPOSES.map((purpose) => [purpose, { ...epoch.keys[purpose], privateKeySealed: null }]),
        ),
      };
    }
  }
  manifest.records.ticketEpoch = await rewrite(staged, manifest.records.ticketEpoch, retired());
}

/** Migrations seed the members group and the site limits on a fresh instance; recreate them when lost. */
async function restoreSeeds(staged: string, manifest: ArchiveManifest, recovery: Recovery) {
  let members = false;
  for await (const row of readKind(staged, manifest, "group")) if (row.groupId === MEMBERS_GROUP) members = true;
  if (!members) {
    const openedAt = new Date(manifest.createdAt).toISOString().slice(0, 10) + "T00:00:00.000Z";
    async function* withSeed() {
      yield* readRecordFile(staged, manifest.records.group, identity);
      yield {
        groupId: MEMBERS_GROUP,
        family: MEMBERS_GROUP,
        generation: 1,
        openedAt,
        overlapUntil: null,
        closeAtSize: null,
        closedAt: null,
        startedBy: null,
        evidence: null,
      };
    }
    manifest.records.group = await rewrite(staged, manifest.records.group, withSeed());
    recovery.notes.push(`Restored the default members group with opening date ${openedAt}.`);
  }
  if (!manifest.records.limits.count) {
    // Every limit change records the complete values it set and the revision it made.
    let latest: ArchiveRecords["limitChange"] | undefined;
    for await (const change of readKind(staged, manifest, "limitChange"))
      if (!latest || change.revision > latest.revision) latest = change;
    const limits = latest ? { values: latest.values, revision: latest.revision } : { values: {}, revision: 0 };
    manifest.records.limits = await rewrite(staged, manifest.records.limits, listed(limits));
    recovery.notes.push(
      latest
        ? `Rebuilt the site limits from the latest limit change kept (revision ${latest.revision}).`
        : "Restored the default site limits: no limit change was kept.",
    );
  }
}

/**
 * Closes, as of `day`, each petition of `ids` that could still be signed, with its change in the petition's
 * history, and returns the `change` entries announcing those closes.
 */
async function closePetitions(staged: string, manifest: ArchiveManifest, ids: readonly string[], day: string) {
  const kept = new Set(ids);
  /** Per petition closed, its last change's number and its close. */
  const closed = new Map<string, { seq: number; close: ReturnType<typeof transitionRecord> }>();
  async function* closing() {
    for await (const petition of readKind(staged, manifest, "petition")) {
      const facts = kept.has(petition.id) ? closeFactsFor(petition, day) : undefined;
      if (!facts) {
        yield petition;
        continue;
      }
      closed.set(petition.id, {
        seq: 0,
        close: transitionRecord("close", { by: "recovery" }, facts.state, "recovery"),
      });
      yield { ...petition, ...facts };
    }
  }
  manifest.records.petition = await rewrite(staged, manifest.records.petition, closing());
  async function* withCloses() {
    for await (const change of readKind(staged, manifest, "petitionChange")) {
      const closing = closed.get(change.petitionId);
      if (closing) closing.seq = change.seq;
      yield change;
    }
    for (const [petitionId, { seq, close }] of closed) yield { petitionId, seq: seq + 1, day, ...close.change };
  }
  manifest.records.petitionChange = await rewrite(staged, manifest.records.petitionChange, withCloses());
  return [...closed].map(([petitionId, { close }]): Announcement => ({
    kind: "change",
    petitionId,
    data: close.entry,
  }));
}

/** Appends `announcements` to the staged log as of `day`, each chained onto the entry before it. */
async function appendToLog(
  staged: string,
  manifest: ArchiveManifest,
  day: string,
  announcements: (head: LogEntry) => Announcement[],
) {
  async function* appended() {
    let head: LogEntry = { seq: 0, entryHash: GENESIS_HASH };
    for await (const entry of readKind(staged, manifest, "log")) {
      head = entry;
      yield entry;
    }
    for (const { kind, petitionId, data } of announcements(head)) {
      const record: ArchiveRecords["log"] = {
        seq: head.seq + 1,
        day,
        kind,
        petitionId,
        payload: transparencyBody(kind, petitionId, day, data),
        entryHash: head.entryHash,
      };
      record.entryHash = await deriveLogHash(head.entryHash, { kind: "log", record });
      head = record;
      yield record;
    }
  }
  manifest.records.log = await rewrite(staged, manifest.records.log, appended());
}

/**
 * Moves the staged log, as it is, to a retired log of the next generation, leaving the log empty. Returns how many
 * entries it moved, and what those it can read announced, for the new log to announce again; a `recovered` entry
 * named a head of the retired log, so it is not repeated.
 */
async function retireLog(staged: string, manifest: ArchiveManifest) {
  let retired = 0;
  const announcements: Announcement[] = [];
  async function* generations() {
    let generation = 0;
    for await (const row of readKind(staged, manifest, "retiredLog")) {
      generation = row.generation;
      yield row;
    }
    for await (const entry of readKind(staged, manifest, "log")) {
      retired++;
      const body = readTransparency(entry);
      if (body && body.kind !== "recovered")
        announcements.push({ kind: body.kind, petitionId: body.petitionId, data: body.data } as Announcement);
      yield { generation: generation + 1, ...entry };
    }
  }
  manifest.records.retiredLog = await rewrite(staged, manifest.records.retiredLog, generations());
  manifest.records.log = await rewrite(staged, manifest.records.log, empty());
  return { retired, announcements };
}

/** The last entry of the latest retired log, which a log's first `recovered` entry names. */
async function lastRetired(staged: string, manifest: ArchiveManifest) {
  let last: ArchiveRecords["retiredLog"] | undefined;
  for await (const row of readKind(staged, manifest, "retiredLog")) last = row;
  return last;
}

/**
 * When a rescue kept something: closes the petitions kept on their own signature as of the restore day, and
 * appends the public `recovered` entry and the entries announcing the kept records again. Existing log entries
 * are never changed. Returns what the rescues kept and added; `cutLog` is how many log entries were left out.
 */
async function announceRescues(
  staged: string,
  manifest: ArchiveManifest,
  recovery: Recovery,
  checker: ArchiveChecker,
  taken: { rescues: readonly RescueName[]; cutLog: number },
): Promise<RescueCounts> {
  const reannounced = await checker.announcements();
  const restart = taken.rescues.includes("restart") ? await retireLog(staged, manifest) : undefined;
  const counts: RescueCounts = {
    unreadableLog: checker.unreadable.length,
    groupRoots: reannounced.filter(({ kind }) => kind === "group-roots").length,
    ownSignature: checker.ownSignature.length,
    keyCopy: checker.keyCopied.length,
    added: 0,
    cutLog: taken.cutLog,
    ...(restart && { retired: restart.retired }),
  };
  const rescues = RESCUE_NAMES.filter((name) => RESCUES[name].effect(counts));
  if (!rescues.length) return counts;
  for (const name of rescues) recovery.notes.push(`--rescue ${name} ${RESCUES[name].effect(counts)}`);
  let limits: ArchiveRecords["limits"] | undefined;
  for await (const row of readKind(staged, manifest, "limits")) limits = row;
  const day = dayIn(new Date(), siteTimeZone({ timeZone: limits?.values.timeZone ?? "UTC" }, "UTC"));
  const closes = await closePetitions(staged, manifest, checker.ownSignature, day);
  const announcements = [...(restart?.announcements ?? []), ...reannounced, ...closes];
  const retiredHead = await lastRetired(staged, manifest);
  await appendToLog(staged, manifest, day, (head) => {
    const follows: LogEntry & { generation?: number } = head.seq === 0 && retiredHead ? retiredHead : head;
    return [
      {
        kind: "recovered",
        petitionId: null,
        data: {
          archiveDigest: manifest.digest,
          ...(manifest.release !== undefined && { archiveRelease: manifest.release }),
          previousHead: toHex(follows.entryHash),
          previousSeq: follows.seq,
          ...(follows.generation !== undefined && { retiredGeneration: follows.generation }),
          rescues,
        },
      },
      ...announcements,
    ];
  });
  counts.added = 1 + announcements.length + closes.length;
  const kinds = new Map<string, number>();
  for (const { kind } of announcements) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  recovery.notes.push(
    `The log gains a public entry saying this instance was recovered with --rescue ${rescues.join(",")}${announcements.length ? `, then ${announcements.length} entries announcing again what they kept (${[...kinds].map(([kind, count]) => `${count} ${kind}`).join(", ")})` : ""}.${closes.length ? ` The ${closes.length} petitions kept on their authors' signatures that could still be signed are closed as of ${day}.` : ""}`,
  );
  return counts;
}

/** The keys of the owners of one kind that the staged records restore. */
async function ownerIds(staged: string, manifest: ArchiveManifest, owner: PluginRecordOwner) {
  const ids = new Set<string>();
  for await (const row of readRecordFile(staged, manifest.records[owner], identity)) {
    const key = ownerKey(owner, fieldsOf(row));
    if (key) ids.add(key);
  }
  return ids;
}

/**
 * Keeps each module's records whose owners were restored. A module that is not configured, or whose files fail
 * verification, is missing: refused unless --skip-missing-plugins.
 */
async function recoverPlugins(
  source: string,
  staged: string,
  manifest: ArchiveManifest,
  plugins: ReadonlyMap<string, PluginArchive>,
  options: ImportOptions,
  recovery: Recovery,
) {
  const restored = {
    account: await ownerIds(staged, manifest, "account"),
    petition: await ownerIds(staged, manifest, "petition"),
    petitionChange: await ownerIds(staged, manifest, "petitionChange"),
  };
  for (const [id, entries] of Object.entries(manifest.plugins)) {
    const plugin = plugins.get(id);
    const count = recordCount(entries);
    const omitted: string[] = [];
    let problem = plugin ? undefined : absentPlugin(id, options.plugins);
    try {
      for (const [kind, entry] of plugin ? Object.entries(entries) : []) {
        const owners = Object.entries(plugin!.owners[kind] ?? {});
        const petitionField = owners.find(([, owner]) => owner === "petition")?.[0];
        async function* owned() {
          let index = 0;
          for await (const raw of readRecordFile(source, entry, identity)) {
            index++;
            const row = fieldsOf(raw);
            const lost = owners.find(([field, owner]) => {
              const value = row?.[field];
              const key =
                owner === "petitionChange"
                  ? changeKey(row?.[petitionField!], value)
                  : typeof value === "string"
                    ? value
                    : undefined;
              return key !== undefined && recovery.ownerLost(owner, key, restored);
            });
            if (lost) omitted.push(`${id}/${kind} record ${index} omitted: its ${lost[1]} was omitted`);
            else yield raw;
          }
        }
        await makeArchiveDirectory(dirname(join(staged, entry.file)));
        entries[kind] = await writeRecordFile(staged, entry.file, owned());
      }
    } catch (error) {
      if (!(error instanceof ArchiveRefused)) throw error;
      problem = "its files failed verification";
    }
    if (!problem) {
      recovery.notes.push(...omitted);
      continue;
    }
    // A module that is not configured was refused before staging, unless --skip-missing-plugins.
    if (!options.skipMissingPlugins)
      throw missingPlugins([id], "failed verification", "Use a copy of the archive whose plugin files verify,");
    recovery.notes.push(skippedPluginNote({ id, count }, problem));
    Reflect.deleteProperty(manifest.plugins, id);
  }
}

/**
 * Stages a coherent copy of a damaged archive beside it (readable by its owner only, as it holds private records),
 * passes it to `restore` with the recovery's notes and what the rescues kept, and always
 * removes the copy afterwards.
 */
export async function withRecoveredArchive<T>(
  directory: string,
  manifest: ArchiveManifest,
  plugins: ReadonlyMap<string, PluginArchive>,
  options: ImportOptions,
  restore: (directory: string, omissions: string[], rescued: RescueCounts) => Promise<T>,
): Promise<T> {
  const recovery = new Recovery();
  // Beside the archive, not in a shared temporary directory: the staged copy holds the same private records.
  // mkdtemp creates the directory readable by its owner only (0700).
  const parent = dirname(resolve(directory));
  await refuseInsideWorkingTree(parent);
  const prefix = `.${basename(resolve(directory))}.recovery-`;
  // A run that was killed leaves its staged copy behind; nothing else removes it.
  for (const name of await readdir(parent).catch(() => []))
    if (name.startsWith(prefix))
      options.log?.(
        `${join(parent, name)} was left by an earlier recovery that did not finish. It holds a copy of the archive's private records: delete it (rm -r ${join(parent, name)}).`,
      );
  const staged = await mkdtemp(join(parent, prefix)).catch((error: unknown) => {
    throw new ArchiveRefused(
      `cannot stage the recovery beside the archive, in ${parent} (${(error as { code?: unknown }).code ?? "error"}): copy the archive into a writable directory and recover from there`,
    );
  });
  try {
    await makeArchiveDirectory(join(staged, "records"));
    recovery.notes.push(
      ...(manifest.problems ?? []).map((problem) => `The export could not save everything: ${problemLine(problem)}`),
    );
    // A kind the export could not save whole lost records unseen: hold back what they protected, as for a damaged file.
    for (const { scope, part } of manifest.problems ?? [])
      if (scope === "kind" && ARCHIVE_KINDS.includes(part as ArchiveKind)) recovery.omit(part as ArchiveKind);
    if (manifest.release === undefined || manifest.release !== options.release)
      recovery.notes.push(
        `Accounts are restored. The archive comes from release ${manifest.release ?? "unknown"} and this is release ${options.release ?? "unknown"}: passkeys made under another release may not unlock their accounts; recovery codes will (see docs/instance-export-import.md).`,
      );
    const rescues = options.rescues ?? [];
    const archivedLog = manifest.records.log.count;
    const checker = await recoverCore(directory, staged, manifest, recovery, rescues);
    for (const epochId of checker.keyCopied) recovery.retire(epochId, epochEnded.keyCopy);
    await rebuildEpochs(staged, manifest, recovery);
    await retireEpochs(staged, manifest, recovery);
    await restoreSeeds(staged, manifest, recovery);
    const cutLog = archivedLog - manifest.records.log.count;
    const rescued = await announceRescues(staged, manifest, recovery, checker, { rescues, cutLog });
    await recoverPlugins(directory, staged, manifest, plugins, options, recovery);
    // The copy holds only what verified, so the export's problems are notes now, not a reason to refuse it.
    const { digest: _digest, problems: _problems, ...body } = manifest;
    await writeArchiveFile(join(staged, "manifest.json"), JSON.stringify(await sealManifest(body)));
    // The notes are returned once the import succeeds; a refused import restores none of what they describe.
    return await restore(staged, recovery.notes, rescued);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}
