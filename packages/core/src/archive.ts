// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Coherence checks for instance archive records, without access to the source or target. Recovery's rescue options
 * (`CheckerOptions`) let some records stand on their own evidence, each listed with the entry that announces it again,
 * so only a log holding those entries passes a strict check. A retired log is checked only as a chain, from the
 * genesis hash; the log that follows it must start with a `recovered` entry naming its last entry.
 */
import {
  bytesEqual,
  canonicalize,
  createRecordedPasskeyVerifier,
  fromBase64Url,
  GENESIS_HASH,
  readTransparencyEntry,
  toBase64Url,
  toHex,
  verifyPublishEvidence,
} from "@petitions/crypto";
import {
  advanceModeration,
  ArchiveGroup,
  deriveLogHash,
  derivePetition,
  deriveRetrieval,
  type ChainedKind,
} from "./archive-derive.ts";
import { ARCHIVE_KINDS, type ArchiveEpochKeys, type ArchiveKind, type ArchiveManifest } from "./archive-format.ts";
import type { ArchiveEntry, ArchiveRecords } from "./archive-records.ts";
import { MODERATION_EVIDENCE, REMOVAL_KEEPS_KIND, removalRedaction } from "./change-content.ts";
import { EMPTY_GROUP_ROOT } from "./constants.ts";
import { compareSlots, type Slot } from "./dates.ts";
import { validPetitionContact } from "./petition-document.ts";
import { KEY_PURPOSES } from "./key-purposes.ts";
import { parsePublishEvidence } from "./rows.ts";
import type { GroupOperation, LogEntry, PetitionRow, TicketKeyRow } from "./rows.ts";
import { keyAnnouncements } from "./services/membership/epoch-keys.ts";
import { groupOperationsHash, groupRootsEntry, slotRuns } from "./services/membership/groups.ts";
import { moderationContent } from "./services/moderation/moderation.ts";
import { publicationEntry } from "./services/petitions/publish.ts";
import {
  readTransparency,
  type Announcement,
  type LoggedTransparency,
  type TransparencyPayloads,
} from "./transparency.ts";
import { NO_MODERATION, type ModerationState } from "./visibility.ts";

export * from "./archive-format.ts";
export * from "./archive-records.ts";
export * from "./archive-derive.ts";

type PublishLogged = TransparencyPayloads["publish"];

/** The record a finding names, so recovery can leave it out. */
interface Source<K extends ArchiveKind> {
  kind: K;
  index: number;
}

interface GroupAnnouncement {
  source: Source<"log" | "queuedLog">;
  slot: number;
  slotMinutes: number;
  firstBatch: number;
  lastBatch: number;
  previousRoot: string;
  operationsHash: string;
  finalRoot: string;
  size: number;
}

interface GroupHistory {
  tree: ArchiveGroup;
  nextAnnouncement: number;
  operations: GroupOperation[];
  previousRoot: string;
  previousSlot?: Slot;
}

interface PetitionHistory {
  index: number;
  removedOn: string | null;
  purged: boolean;
  changes: number;
  moderation: ModerationState;
  /** Its `moderation` changes, which its actions must match one by one in revision order. */
  moderationChanges: { day: string; content: string; evidence: string }[];
  actions: number;
  /** Contents of its other changes, which removal must have redacted. */
  otherChanges: string[];
  /** Kept on its author's signature, without a publish entry. */
  ownSignature: boolean;
}

/** How the checker reports, and what it lets stand when the log does not announce it. */
export interface CheckerOptions {
  /** Takes each finding about a record, so recovery can leave the record out. */
  onFinding?: (kind: ArchiveKind, index: number, reason: string) => void;
  /**
   * Takes a submission or notice stamped with an export its petition has no retrieval for, in place of a finding:
   * recovery clears the stamp so the record is delivered again.
   */
  onUnretrievedStamp?: (kind: "submission" | "withdrawalNotice", index: number) => void;
  /**
   * "own-signature": a petition the log does not publish stands on its author's signature over its stored
   * version, under the key its document names, and its moderation on its actions.
   */
  publication?: "logged" | "own-signature";
  /** An epoch key the log does not announce stands on this copy of the epochs' public keys (the manifest's). */
  keyCopy?: readonly ArchiveEpochKeys[];
  /** "commitments": a group's logged roots after its last announcement stand on their commitments. */
  groupRoots?: "logged" | "commitments";
}

const genesis: LogEntry = { seq: 0, entryHash: GENESIS_HASH };

/** The entry before a logged one, or for the first, the last of the latest retired log, with its generation. */
type Predecessor = LogEntry & { generation?: number };

/** The manifest's copy of an epoch's public keys. */
export const archivedEpochKeys = (epoch: TicketKeyRow): ArchiveEpochKeys => ({
  epochId: epoch.epochId,
  publicKeys: Object.fromEntries(
    KEY_PURPOSES.map((purpose) => [purpose, toBase64Url(epoch.keys[purpose].publicKeySpki)]),
  ) as ArchiveEpochKeys["publicKeys"],
});

export class ArchiveChecker {
  readonly findings: string[] = [];
  /** The ids of the petitions and epochs that stand without their announcement, as `announcements()` lists them. */
  readonly ownSignature: string[] = [];
  readonly keyCopied: string[] = [];
  readonly counts: Partial<Record<ArchiveKind, number>> = {};
  private readonly maxFindings = 200;
  private latestBlobRevision = 0;

  private retiredHead: (LogEntry & { generation: number }) | undefined;
  /** Whether the log starts with a `recovered` entry naming the last entry of the latest retired log. */
  private continuesRetired = false;
  private transparency = genesis;
  private readonly signatureLogs = new Map<string, LogEntry>();
  private readonly published = new Map<string, PublishLogged[]>();
  /** Per petition, the public content of each logged or queued moderation entry not yet matched by an action. */
  private readonly moderationLogged = new Map<string, string[]>();
  private readonly credentialOwners = new Map<string, string>();
  /** Each key announcement's data, by `<key name>:<epoch>`. */
  private readonly keysLogged = new Map<string, string>();
  /** Per petition and export number, the submissions and notices stamped with it: a retrieval must record it. */
  private readonly stamped = new Map<
    string,
    { exportNo: number; sources: Source<"submission" | "withdrawalNotice">[] }
  >();
  private readonly retrieved = new Set<string>();
  private readonly groupAnnouncements = new Map<string, GroupAnnouncement[]>();
  private readonly accounts = new Set<string>();
  private readonly credentials = new Map<string, Map<string, string>>();
  private readonly groups = new Map<string, GroupHistory>();
  /** Each epoch's public keys, as the manifest copies them. */
  private readonly epochs = new Map<string, ArchiveEpochKeys>();
  private readonly petitions = new Map<string, PetitionHistory>();
  private readonly removals = new Map<string, string>();
  private readonly actions = new Set<string>();
  private readonly unreadablePositions: number[] = [];
  /** The position of the last `recovered` entry whose rescues kept the entries before it that cannot be read. */
  private keptThrough = 0;
  /** Entries announcing again what stands without its announcement, in record order; then each group's roots. */
  private readonly reannounced: Announcement[] = [];
  private readonly unannouncedRoots = new Map<string, ArchiveRecords["groupChange"][]>();

  private readonly options: CheckerOptions;

  constructor(options: CheckerOptions = {}) {
    this.options = options;
  }

  /**
   * The positions of log entries whose payload this release cannot read as an entry at all, and that no `recovered`
   * entry after them kept. They are not findings: such an entry still chains, and adds nothing to what the checks
   * read, never by its outer kind or petition.
   */
  get unreadable(): number[] {
    return this.unreadablePositions.filter((position) => position > this.keptThrough);
  }

  /** The entries that announce again what stands without its announcement: complete once a pass has no findings. */
  async announcements(): Promise<Announcement[]> {
    const roots: Announcement[] = [];
    for (const [groupId, changes] of this.unannouncedRoots) {
      let previousRoot = this.groups.get(groupId)!.previousRoot;
      for (const run of slotRuns(changes)) {
        roots.push({
          kind: "group-roots",
          petitionId: null,
          data: await groupRootsEntry(groupId, previousRoot, run, run),
        });
        previousRoot = run.at(-1)!.root;
      }
    }
    return [...this.reannounced, ...roots];
  }

  private fail(kind: ArchiveKind, message: string, index = this.counts[kind] ?? 0): void {
    if (index > 0) this.options.onFinding?.(kind, index, message);
    if (this.findings.length < this.maxFindings) this.findings.push(`${kind}: ${message}`);
    else if (this.findings.length === this.maxFindings) this.findings.push("… further findings omitted");
  }

  async record<K extends ArchiveKind>(kind: K, record: ArchiveRecords[K]): Promise<void> {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    try {
      await this.check({ kind, record } as ArchiveEntry);
    } catch (error) {
      this.fail(kind, error instanceof Error ? error.message : String(error));
    }
  }

  private async check(entry: ArchiveEntry): Promise<void> {
    const { kind, record } = entry;
    switch (kind) {
      case "retiredLog": {
        const generation = this.retiredHead?.generation ?? 0;
        if (record.generation !== generation && record.generation !== generation + 1)
          this.fail(kind, `the retired logs have a gap at ${record.generation}`);
        const previous = this.retiredHead?.generation === record.generation ? this.retiredHead : genesis;
        this.retiredHead = { ...(await this.chain(previous, entry)), generation: record.generation };
        return;
      }
      case "log": {
        const follows = this.counts.log === 1 ? (this.retiredHead ?? genesis) : this.transparency;
        this.transparency = await this.chain(this.transparency, entry);
        return this.transparencyPayload(kind, record, `entry ${record.seq}`, follows);
      }
      case "queuedLog":
        return this.transparencyPayload(kind, record, `queued ${record.kind} entry`);
      case "account":
        this.accounts.add(record.id);
        return;
      case "credential": {
        if (!this.accounts.has(record.accountId)) this.fail(kind, "credential of unknown account");
        let credentials = this.credentials.get(record.accountId);
        if (!credentials) this.credentials.set(record.accountId, (credentials = new Map()));
        credentials.set(record.id, toHex(record.publicKey));
        this.credentialOwners.set(toHex(record.publicKey), record.accountId);
        return;
      }
      case "keyring":
        if (!this.accounts.has(record.accountId)) this.fail(kind, "keyring of unknown account");
        for (const credentialId of Object.keys(record.passkeyWraps))
          if (!this.credentials.get(record.accountId)?.has(credentialId))
            this.fail(kind, "a wrap names a credential the account does not have");
        return;
      case "blob":
      case "profile":
      case "administrator":
        if (kind === "blob") this.latestBlobRevision = Math.max(this.latestBlobRevision, record.revision);
        if (!this.accounts.has(record.accountId)) this.fail(kind, "record of unknown account");
        return;
      case "group":
        this.groups.set(record.groupId, {
          tree: new ArchiveGroup(),
          nextAnnouncement: 0,
          operations: [],
          previousRoot: EMPTY_GROUP_ROOT,
        });
        return;
      case "groupChange":
        return this.groupChange(record);
      case "pendingCommitment": {
        const group = this.groups.get(record.groupId);
        if (!group) this.fail(kind, "commitment of unknown group");
        else if (group.tree.has(record.commitment)) this.fail(kind, "a pending commitment is already applied");
        return;
      }
      case "ticketEpoch":
        return this.ticketEpoch(record);
      case "spentTicket":
      case "spentAdmission":
      case "spentAllowance":
        if (!this.epochs.has(record.epochId)) this.fail(kind, "record of unknown ticket epoch");
        return;
      case "petition":
        return this.petition(record);
      case "petitionChange": {
        const petition = this.petitions.get(record.petitionId);
        if (!petition) return this.fail(kind, "change of unknown petition");
        if (record.seq !== ++petition.changes) this.fail(kind, `a petition's changes have a gap at ${record.seq}`);
        if (record.kind === REMOVAL_KEEPS_KIND) petition.moderationChanges.push(record);
        else if (petition.removedOn !== null) petition.otherChanges.push(record.content);
        return;
      }
      case "submission":
        this.stamp(kind, record);
        return this.checkPayload(kind, record.petitionId, { held: [record.ciphertext, record.sealedStatement] });
      case "withdrawalNotice":
        this.stamp(kind, record);
        return this.checkPayload(kind, record.petitionId, { held: [record.sealedStatement] });
      case "retrieval":
        this.retrieved.add(`${record.petitionId}:${record.exportNo}`);
        this.checkPayload(kind, record.petitionId, { clearable: [record.resumeTokenHash, record.resumeExpires] });
        deriveRetrieval(record);
        return;
      case "queuedSignatureLog":
        if (!this.petitions.has(record.petitionId)) this.fail(kind, "entry of unknown petition");
        return;
      case "removal": {
        this.removals.set(record.petitionId, record.day);
        const petition = this.petitions.get(record.petitionId);
        if (!petition) return this.fail(kind, "removal of unknown petition");
        if (petition.otherChanges.some((content) => content !== removalRedaction(record.removalId)))
          this.fail(kind, "a removed petition's change keeps content its removal redacts");
        return;
      }
      case "moderationAction": {
        this.actions.add(record.id);
        const petition = this.petitions.get(record.petitionId);
        if (!petition) return this.fail(kind, "action on unknown petition");
        petition.moderation = advanceModeration(petition.moderation, record);
        this.publicModeration(record.petitionId, petition, record);
        return;
      }
      case "report":
        if (record.petitionId !== null && !this.petitions.has(record.petitionId))
          this.fail(kind, "report on unknown petition");
        if (record.actionId !== null && !this.actions.has(record.actionId))
          this.fail(kind, "report points to an unknown action");
        return;
      case "signatureLog": {
        if (!this.petitions.has(record.petitionId)) this.fail(kind, "entry of unknown petition");
        const previous = this.signatureLogs.get(record.petitionId) ?? genesis;
        this.signatureLogs.set(record.petitionId, await this.chain(previous, entry));
        return;
      }
    }
  }

  private async chain(previous: LogEntry, entry: ArchiveEntry<ChainedKind>): Promise<LogEntry> {
    const { kind, record } = entry;
    if (record.seq !== previous.seq + 1) this.fail(kind, `the log has a gap at ${record.seq}`);
    const entryHash = await deriveLogHash(previous.entryHash, entry);
    if (!bytesEqual(entryHash, record.entryHash)) this.fail(kind, `entry ${record.seq} does not chain`);
    return { seq: record.seq, entryHash };
  }

  /** `follows`: for a logged entry, the one before it; a `recovered` entry that names a retired log must name it. */
  private transparencyPayload(
    kind: "log" | "queuedLog",
    record: ArchiveRecords["log"] | ArchiveRecords["queuedLog"],
    description: string,
    follows?: Predecessor,
  ): void {
    const body = readTransparency(record);
    // Unread, not wrong: a payload that is no entry, or one whose outer row agrees but whose kind this release
    // does not know. A readable entry under another outer row is still a finding.
    const read = readTransparencyEntry(record);
    if (!body && kind === "log" && (!read || read.outerMatches))
      return void this.unreadablePositions.push(this.counts.log!);
    if (!body) return this.fail(kind, `${description} disagrees with its payload`);
    switch (body.kind) {
      case "publish":
        if (kind === "log" && body.petitionId !== null) {
          const list = this.published.get(body.petitionId) ?? [];
          list.push(body.data as PublishLogged);
          this.published.set(body.petitionId, list);
        }
        return;
      case "moderation":
        if (body.petitionId !== null) {
          const list = this.moderationLogged.get(body.petitionId) ?? [];
          list.push(canonicalize(body.data));
          this.moderationLogged.set(body.petitionId, list);
        }
        return;
      case "group-roots":
        return this.groupAnnouncement(kind, body.data);
      case "recovered": {
        if (!follows) return;
        const { previousHead, previousSeq, retiredGeneration, rescues } = body.data;
        if (retiredGeneration !== undefined || follows.generation !== undefined) {
          if (
            retiredGeneration !== follows.generation ||
            previousHead !== toHex(follows.entryHash) ||
            previousSeq !== follows.seq
          )
            this.fail(kind, `${description} does not name the last entry of the latest retired log`);
          else this.continuesRetired = true;
        }
        if (Array.isArray(rescues) && rescues.includes("log")) this.keptThrough = this.counts.log!;
        return;
      }
      case "ticket-key":
      case "admission-key":
      case "guest-key":
      case "guest-withdrawal-key": {
        const { epochId } = body.data;
        if (typeof epochId !== "string") return;
        const name = `${body.kind}:${epochId}`;
        if (this.keysLogged.has(name)) this.fail(kind, `${name} is announced more than once`);
        this.keysLogged.set(name, canonicalize(body.data));
        return;
      }
    }
  }

  private async ticketEpoch(record: ArchiveRecords["ticketEpoch"]): Promise<void> {
    const keys = archivedEpochKeys(record);
    if (this.epochs.has(record.epochId))
      this.fail("ticketEpoch", `ticket epoch ${record.epochId} appears more than once`);
    this.epochs.set(record.epochId, keys);
    if (KEY_PURPOSES.some((purpose) => (record.keys[purpose].privateKeySealed === null) !== record.destroyed))
      this.fail("ticketEpoch", "an epoch's private keys disagree with whether it is destroyed");
    const copy = this.options.keyCopy?.find(({ epochId }) => epochId === record.epochId);
    const copied = copy !== undefined && canonicalize(copy) === canonicalize(keys);
    // The announcements fix each key, the epoch's window and, with the ticket key, its protocol (the anonymity floor).
    const expected = await keyAnnouncements(record);
    const unannounced = expected.filter(({ kind }) => !this.keysLogged.has(`${kind}:${record.epochId}`));
    for (const { kind, data } of expected) {
      const logged = this.keysLogged.get(`${kind}:${record.epochId}`);
      if ((logged !== undefined || !copied) && logged !== canonicalize(data))
        this.fail(
          "ticketEpoch",
          `epoch ${record.epochId} differs from its ${kind} announcement in the transparency log`,
        );
    }
    if (!copied || !unannounced.length) return;
    this.keyCopied.push(record.epochId);
    this.reannounced.push(...unannounced);
  }

  private groupAnnouncement(
    kind: "log" | "queuedLog",
    body: Extract<LoggedTransparency, { kind: "group-roots" }>["data"],
  ): void {
    const { groupId, slot, slotMinutes, firstBatch, lastBatch, previousRoot, operationsHash, finalRoot, size } = body;
    if (
      typeof groupId !== "string" ||
      typeof slot !== "number" ||
      !Number.isSafeInteger(slot) ||
      typeof slotMinutes !== "number" ||
      !Number.isSafeInteger(slotMinutes) ||
      slotMinutes <= 0 ||
      typeof firstBatch !== "number" ||
      !Number.isSafeInteger(firstBatch) ||
      firstBatch < 1 ||
      typeof lastBatch !== "number" ||
      !Number.isSafeInteger(lastBatch) ||
      lastBatch < firstBatch ||
      typeof previousRoot !== "string" ||
      typeof operationsHash !== "string" ||
      typeof finalRoot !== "string" ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 1
    )
      return this.fail(kind, "malformed group-roots announcement");
    const announcements = this.groupAnnouncements.get(groupId) ?? [];
    if (firstBatch !== (announcements.at(-1)?.lastBatch ?? 0) + 1)
      this.fail(kind, `group ${groupId} has an out-of-order group-roots announcement`);
    announcements.push({
      source: { kind, index: this.counts[kind]! },
      slot,
      slotMinutes,
      firstBatch,
      lastBatch,
      previousRoot,
      operationsHash,
      finalRoot,
      size,
    });
    this.groupAnnouncements.set(groupId, announcements);
  }

  private async groupChange(record: ArchiveRecords["groupChange"]): Promise<void> {
    const { groupId, batchNo, slotNo, slotMinutes, added, logged } = record;
    const group = this.groups.get(groupId);
    if (!group) return this.fail("groupChange", "root of unknown group");
    const root = group.tree.add(record);
    const slot = { slotNo, slotMinutes };
    if (group.previousSlot && compareSlots(group.previousSlot, slot) > 0)
      this.fail("groupChange", `group ${groupId} has an out-of-order slot`);
    group.previousSlot = slot;

    const announcement = this.groupAnnouncements.get(groupId)?.[group.nextAnnouncement];
    if (!announcement && logged && this.options.groupRoots === "commitments") {
      const unannounced = this.unannouncedRoots.get(groupId) ?? [];
      unannounced.push(record);
      this.unannouncedRoots.set(groupId, unannounced);
      return;
    }
    if (!announcement || batchNo < announcement.firstBatch || batchNo > announcement.lastBatch) {
      if (logged) this.fail("groupChange", `group ${groupId} logged root ${batchNo} has no announcement`);
      return;
    }
    if (!logged || slotNo !== announcement.slot || slotMinutes !== announcement.slotMinutes)
      this.fail("groupChange", `group ${groupId} batch ${batchNo} disagrees with its announced slot`);
    group.operations.push({ batchNo, added, root: root.root, size: root.size, slotNo });
    if (batchNo !== announcement.lastBatch) return;
    if (
      announcement.previousRoot !== group.previousRoot ||
      announcement.finalRoot !== root.root ||
      announcement.size !== root.size ||
      announcement.operationsHash !== (await groupOperationsHash(group.operations))
    )
      this.fail("groupChange", `group ${groupId} batch ${batchNo} disagrees with its group-roots announcement`);
    group.previousRoot = root.root;
    group.nextAnnouncement++;
    group.operations = [];
  }

  private async petition(record: ArchiveRecords["petition"]): Promise<void> {
    const { petition, version, document } = await derivePetition(record);
    if (!this.accounts.has(petition.authorAccountId)) this.fail("petition", "petition of an unknown author");
    const history: PetitionHistory = {
      index: this.counts.petition!,
      removedOn: record.removedOn,
      purged: petition.state === "purged",
      changes: 0,
      moderation: NO_MODERATION,
      moderationChanges: [],
      actions: 0,
      otherChanges: [],
      ownSignature: false,
    };
    this.petitions.set(petition.id, history);
    // A removed petition's text is erased: only the log commits it.
    if (!document) return void (await this.publication(petition, history));
    if (!(await validPetitionContact(document)))
      this.fail("petition", "author contact does not match its signed commitment");
    const evidence = parsePublishEvidence(version);
    const entry = await this.publication(
      petition,
      history,
      publicationEntry(petition.currentVersionHash, document.author.credentialPublicKey, evidence),
    );
    if (evidence.undertakingHash !== document.undertaking.textHash)
      this.fail("petition", "evidence undertaking differs from the document's");
    // The signing passkey can have been removed. While it remains, its key must match the document.
    const kept = this.credentials.get(document.author.accountId)?.get(document.author.credentialId);
    const credentialPublicKey = fromBase64Url(document.author.credentialPublicKey);
    if (kept !== undefined && kept !== toHex(credentialPublicKey))
      this.fail("petition", "the document names another key for the author's passkey");
    if (
      entry &&
      (entry.credentialPublicKey !== document.author.credentialPublicKey ||
        entry.undertakingHash !== evidence.undertakingHash ||
        entry.authorCiphertextHash !== evidence.authorCiphertextHash ||
        entry.authorStatementHash !== evidence.authorStatementHash ||
        canonicalize(entry.assertion) !== canonicalize(evidence.assertion))
    )
      this.fail("petition", "the logged publication differs from the stored evidence");
  }

  /**
   * The petition's one publish entry in the public log, which also commits a removed petition: its author's
   * signature over the petition's version, under a passkey that no other account holds. Under "own-signature", a
   * petition the log does not publish is checked the same way on the entry its stored evidence makes.
   */
  private async publication(
    petition: PetitionRow,
    history: PetitionHistory,
    stored?: PublishLogged,
  ): Promise<PublishLogged | undefined> {
    const logged = this.published.get(petition.id) ?? [];
    history.ownSignature = !logged.length && stored !== undefined && this.options.publication === "own-signature";
    if (logged.length !== 1 && !history.ownSignature)
      return void this.fail("petition", `publication is logged ${logged.length} times`);
    const entry = history.ownSignature ? stored! : logged[0]!;
    if (entry.versionHash !== toHex(petition.currentVersionHash))
      this.fail("petition", "the logged publication names another version");
    const credentialPublicKey = fromBase64Url(entry.credentialPublicKey);
    const owner = this.credentialOwners.get(toHex(credentialPublicKey));
    if (owner !== undefined && owner !== petition.authorAccountId)
      this.fail("petition", "the logged publication is signed with another account's passkey");
    // The recorded assertion's origin is independent of the restore target.
    if (
      !(await verifyPublishEvidence(
        petition.currentVersionHash,
        entry,
        createRecordedPasskeyVerifier(credentialPublicKey),
      ))
    )
      this.fail("petition", "the author's publication signature does not verify");
    if (!history.ownSignature) return entry;
    this.ownSignature.push(petition.id);
    this.reannounced.push({ kind: "publish", petitionId: petition.id, data: entry });
    return undefined;
  }

  /** An action's public traces: its own change in the petition's history, and its entry in the public log. */
  private publicModeration(
    petitionId: string,
    petition: PetitionHistory,
    action: ArchiveRecords["moderationAction"],
  ): void {
    const data = moderationContent(action);
    const content = canonicalize(data);
    const change = petition.moderationChanges[petition.actions++];
    if (!change || change.content !== content || change.day !== action.day || change.evidence !== MODERATION_EVIDENCE)
      this.fail("moderationAction", `moderation action ${action.id} differs from its change in the petition's history`);
    // Log order within a slot follows hashes, and an entry's day is read apart from the action's: only the
    // contents are matched.
    const logged = this.moderationLogged.get(petitionId) ?? [];
    const at = logged.indexOf(content);
    if (at !== -1) logged.splice(at, 1);
    else if (petition.ownSignature) this.reannounced.push({ kind: "moderation", petitionId, data });
    else this.fail("moderationAction", `moderation action ${action.id} is not in the transparency log`);
  }

  private stamp(
    kind: "submission" | "withdrawalNotice",
    record: { petitionId: string; exportNo: number | null },
  ): void {
    if (record.exportNo === null) return;
    const key = `${record.petitionId}:${record.exportNo}`;
    const stamp = this.stamped.get(key) ?? { exportNo: record.exportNo, sources: [] };
    stamp.sources.push({ kind, index: this.counts[kind]! });
    this.stamped.set(key, stamp);
  }

  /**
   * A purged or removed petition's records hold no payload. A live petition's hold every `held` value; a
   * `clearable` one (a resume token, which expires) may be cleared on any petition.
   */
  private checkPayload(
    kind: "submission" | "withdrawalNotice" | "retrieval",
    petitionId: string,
    { held = [], clearable = [] }: { held?: unknown[]; clearable?: unknown[] },
  ): void {
    const petition = this.petitions.get(petitionId);
    if (!petition) return this.fail(kind, "record of unknown petition");
    if (petition.purged || petition.removedOn !== null) {
      if ([...held, ...clearable].some((value) => value !== null)) this.fail(kind, "record retains purged payload");
    } else if (held.some((value) => value === null)) {
      this.fail(kind, "null payload for a petition that has not been purged or removed");
    }
  }

  finish(): string[] {
    if (this.retiredHead && !this.continuesRetired)
      this.fail(
        "log",
        `the log does not start with an entry naming the last entry of retired log ${this.retiredHead.generation}`,
        this.counts.log ? 1 : 0,
      );
    for (const [id, petition] of this.petitions) {
      if (petition.removedOn !== petition.moderation.removedOn)
        this.fail("petition", `petition ${id}'s removal day disagrees with the moderation fold`, petition.index);
      const removedOn = this.removals.get(id) ?? null;
      if (removedOn !== petition.removedOn)
        this.fail("petition", `petition ${id}'s removal day disagrees with its removal record`, petition.index);
      if (petition.moderationChanges.length !== petition.actions)
        this.fail("petition", `petition ${id} has moderation changes without actions`, petition.index);
      if (this.moderationLogged.get(id)?.length)
        this.fail("petition", `petition ${id} has logged moderation without actions`, petition.index);
    }
    for (const [groupId, announcements] of this.groupAnnouncements) {
      const verified = this.groups.get(groupId)?.nextAnnouncement ?? 0;
      for (const { source } of announcements.slice(verified))
        this.fail(source.kind, `group ${groupId} has an announcement without matching roots`, source.index);
    }
    for (const [key, { exportNo, sources }] of this.stamped)
      if (!this.retrieved.has(key))
        for (const { kind, index } of sources)
          if (this.options.onUnretrievedStamp) this.options.onUnretrievedStamp(kind, index);
          else this.fail(kind, `stamped with export ${exportNo}, which its petition has no retrieval for`, index);
    return this.findings;
  }

  moderationFor(petitionId: string): ModerationState | undefined {
    return this.petitions.get(petitionId)?.moderation;
  }

  /** The manifest's counts, blob revision and copy of the epochs' public keys against the records seen. */
  compareManifest(manifest: ArchiveManifest): void {
    for (const kind of ARCHIVE_KINDS) {
      const expected = manifest.records[kind].count;
      const count = this.counts[kind] ?? 0;
      if (count !== expected) this.fail(kind, `has ${count} records, the manifest says ${expected}`, 0);
    }
    const copied = new Map(manifest.epochKeys.map((keys) => [keys.epochId, keys]));
    for (const epochId of new Set([...this.epochs.keys(), ...copied.keys()])) {
      const record = this.epochs.get(epochId);
      const copy = copied.get(epochId);
      if (!record || !copy || canonicalize(record) !== canonicalize(copy))
        this.fail(
          "ticketEpoch",
          `the manifest's copy of epoch ${epochId}'s public keys ${!copy ? "is missing" : !record ? "has no record" : "differs from its record"}`,
          0,
        );
    }
    if (this.latestBlobRevision > manifest.blobRevision)
      this.fail("blob", "a stored revision exceeds the manifest's blob revision", 0);
  }
}
