// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Ports: everything the core needs from the outside world. Adapters live in
 * packages/adapter-* and apps/server. The core itself performs no I/O.
 */
import type { ArchiveKind } from "./archive-format.ts";
import type { ChallengePurpose } from "./challenge-purpose.ts";
import type { ArchiveRecords } from "./archive-records.ts";
import type { Budget } from "./budgets.ts";
import type { Day } from "./dates.ts";
import type { ExploreQuery } from "./explore.ts";
import type { ModerationActor, ModerationState } from "./visibility.ts";
import type { LifecycleFacts } from "./lifecycle.ts";
import { err, type Err, type Result } from "./result.ts";
import type * as Rows from "./rows.ts";
import type { QueuedTransparencyRow, TransparencyRow } from "./transparency.ts";

export type { FieldRegistry } from "./fields.ts";

/** What an account keeps as opaque ciphertext: its vault's records (shared by its devices) and its drafts. */
export type BlobKind = "vault" | "draft";

export interface Clock {
  now(): Date;
}

export interface Random {
  bytes(length: number): Uint8Array;
  uuid(): string;
  integer(minimum: number, maximum: number): number;
}

export interface MailMessage {
  to: string;
  cc?: readonly string[];
  subject: string;
  text: string;
  /** An HTML alternative to `text`, with the same content. */
  html?: string;
}

/**
 * Thrown by a mailer when the relay answered and refused this message's recipient for good: sending it
 * again cannot succeed. Any other failure means "try again later", and may be the relay itself.
 */
export class MailRejected extends Error {}

/** The unique keys a service answers a conflict on. */
export type ConflictKey = "profile-handle" | "passkey" | "recovery-key" | "account";

/** A transaction's write met a unique key another write took first (a handle, a passkey); it rolled back. */
export class StorageConflict extends Error {
  readonly key: ConflictKey;
  constructor(key: ConflictKey) {
    super(`unique key taken: ${key}`);
    this.key = key;
  }
}

/** For `.catch` on a transaction: a conflict on one of `keys` becomes the refusal `code`; any other failure goes on. */
export const refusedAs =
  <C extends string>(code: C, ...keys: readonly ConflictKey[]) =>
  (error: unknown): Err<C> => {
    if (error instanceof StorageConflict && keys.includes(error.key)) return err(code);
    throw error;
  };

export interface Mailer {
  /** Throws `MailRejected` for a recipient refused for good; any other error leaves the message to be retried. */
  send(message: MailMessage): Promise<void>;
  /** Closes the connections it keeps to the relay. */
  close?(): void;
}

/** Server-held symmetric secret for values only the server may read (epoch private keys, queued mail, mailbox capsules). */
export interface SecretBox {
  seal(plaintext: Uint8Array, context: string): Promise<Uint8Array>;
  open(sealed: Uint8Array, context: string): Promise<Uint8Array>;
  /** Keyed HMAC (quota, rate and place keys, receipts); the key never leaves the server. */
  mac(context: string, data: Uint8Array): Promise<Uint8Array>;
  /** RFC 9474 §4.2 blind signature with a ticket key sealed under `context`; throws on a value the key refuses. */
  blindSign(sealedKey: Uint8Array, context: string, blinded: Uint8Array): Promise<Uint8Array>;
}

export interface VerifiedAssertion {
  accountId: string;
  credentialId: string;
  credentialPublicKey: Uint8Array;
  /** The raw evidence, for publication in logs. */
  evidence: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    credentialId: string;
  };
}

/** WebAuthn assertion verification with user verification and an action-bound challenge. */
export interface AssertionVerifier {
  verifyAssertion(
    response: unknown,
    expectedChallenge: Uint8Array,
  ): Promise<Result<VerifiedAssertion, "assertion-invalid">>;
}

/** Identity attestation provider. Sites without attestation use `attestation-none`. */
export interface AttestationProvider {
  id: string;
  version: number;
  displayNameKey: string;
  inputs: readonly { id: string; type: string; labelKey: string }[];
  runsAt: "browser" | "attestation-service";
  evidenceKind: "none" | "eudi-wallet" | "zktls" | "proxy";
  /** The key of a plain-language summary of what data the provider sees, for the privacy page. */
  dataSeenKey: string;
  verify(input: {
    commitment: string;
    evidence: unknown;
  }): Promise<Result<{ matched: boolean; evidenceHash: Uint8Array }, string>>;
}

export interface PetitionStore {
  getPetition(id: string): Promise<Rows.PetitionRow | undefined>;
  getPetitionBySlug(slug: string): Promise<Rows.PetitionRow | undefined>;
  lockPetition(id: string, mode: "share" | "update"): Promise<Rows.PetitionRow | undefined>;
  insertPetition(row: Rows.PetitionRow): Promise<void>;
  updateLifecycle(id: string, facts: LifecycleFacts): Promise<void>;
  updateReviewedCount(id: string, reviewedCount: Rows.ReviewedCount): Promise<void>;
  /** Moderation actions only. */
  updateModeration(id: string, moderation: ModerationState): Promise<void>;
  insertModerationAction(row: Rows.ModerationActionRow): Promise<void>;
  findModerationActionByNonce(nonceHash: Uint8Array): Promise<Rows.ModerationActionRow | undefined>;
  /** The administrator's log: the latest actions, newest first. */
  listRecentModerationActions(limit: number): Promise<Rows.ModerationActionRow[]>;
  /**
   * Transaction-scoped lock on one actor's daily moderation quota, so concurrent actions on different
   * petitions count and record one after another (the automated checks' daily cap).
   */
  lockModerationQuota(actor: ModerationActor, day: Day): Promise<void>;
  /**
   * Petitions still hidden whose every moderation action was taken by `actor` (automated checks): they wait
   * for a person, however long ago they were hidden. Newest hide first.
   */
  listHiddenOnlyBy(actor: ModerationActor): Promise<string[]>;
  getAdministrator(): Promise<Rows.AdministratorRow | undefined>;
  /** Locks the administrator row for the rest of the transaction. */
  lockAdministrator(): Promise<Rows.AdministratorRow | undefined>;
  putAdministrator(row: Rows.AdministratorRow): Promise<void>;
  listModerationActions(petitionId: string): Promise<Rows.ModerationActionRow[]>;
  /** Actions recorded on this day by one actor (the automated checks' daily cap). */
  countModerationActions(actor: ModerationActor, day: Day): Promise<number>;
  /** Records a removal (one-way: the database refuses any later change). */
  insertRemoval(petitionId: string, removalId: string, day: Day): Promise<void>;
  /**
   * Erases a removed petition: the document, its text copies (and so the search index), the reviewed
   * count, private-key wraps, signer records, sealed statements, resume tokens, the snapshot rows and the
   * content of its change history (moderation entries excepted). Only after `insertRemoval`.
   */
  erasePetition(petitionId: string, removalId: string): Promise<void>;
  purgePetitionData(id: string): Promise<void>;
  /** The author's goals (author-public content, like updates). */
  updateGoals(petitionId: string, goals: Rows.PetitionRow["goals"]): Promise<void>;
  /** Redacts public statement content; retains the history row. */
  redactPetitionUpdate(petitionId: string, seq: number): Promise<void>;
  slugExists(slug: string): Promise<boolean>;
  /**
   * One page of Explore, ordered over the whole result set; `total` counts every match. Momentum and
   * "most received" read the latest snapshot (`snapshotDay`), petitions missing from it count as 0.
   */
  explorePetitions(
    query: ExploreQuery,
  ): Promise<{ total: number; rows: Rows.PetitionSummary[]; snapshotDay: Day | null }>;
  /** The slugs of the public petitions, newest first. */
  listPublicSlugs(limit: number): Promise<string[]>;
  /** Headline figures for the home page, over public petitions only: open now, signatures received, delivered. */
  publicStats(today: Day): Promise<{ open: number; signatures: number; delivered: number }>;
  latestExploreSnapshotDay(): Promise<Day | null>;
  /**
   * Per public petition: entries in the submissions log on [recentFrom, today) as `recent`, on
   * [previousFrom, recentFrom) as `previous`, and all entries as `total`.
   */
  exploreDayCounts(
    previousFrom: Day,
    recentFrom: Day,
    today: Day,
  ): Promise<{ petitionId: string; recent: number; previous: number; total: number }[]>;
  /** Inserts the day's snapshot (rows already there for that day stay as they are), then deletes snapshots before `deleteBefore`. */
  insertExploreSnapshotAndPrune(
    day: Day,
    rows: readonly { petitionId: string; recent: number; previous: number; total: number; score: number }[],
    deleteBefore: Day,
  ): Promise<void>;
  listPetitionsByAuthor(accountId: string): Promise<Rows.PetitionSummary[]>;
  /** Petitions published on or after a day, newest first, in every moderation state (administration only). */
  listRecentPublications(sinceDay: Day, limit: number, offset?: number): Promise<Rows.PetitionSummary[]>;
  /**
   * The petitions an automatic transition is due on: open past `closesOn`, in adhesion past its end, closed on
   * or before `closedThrough`, archived on or before `archivedThrough`; at most `limit` of them.
   */
  listDuePetitionIds(due: { today: Day; closedThrough: Day; archivedThrough: Day }, limit: number): Promise<string[]>;
  insertPetitionVersion(row: Rows.PetitionVersionRow): Promise<void>;
  getPetitionVersion(petitionId: string): Promise<Rows.PetitionVersionRow | undefined>;
  insertPetitionChange(row: Omit<Rows.PetitionChangeRow, "seq">): Promise<void>;
  listPetitionChanges(petitionId: string): Promise<Rows.PetitionChangeRow[]>;
  countPetitionChanges(petitionId: string, kind: string, day: Day): Promise<number>;
  /** The newest change's number, 0 for none: every change, a removed update included, adds one. */
  lastChangeSeq(petitionId: string): Promise<number>;
}

export interface SubmissionStore {
  /** Last committed public clock boundary. Read under the anonymous intake lock when assigning a slot. */
  publicationCutoff(): Promise<Date>;
  lockAnonymousIntake(): Promise<void>;
  lockAnonymousIntakeShared(): Promise<void>;
  /**
   * Orders a family's admissions and migrations among themselves. Take it after the shared intake lock:
   * publication stays excluded, and signatures on other shards are not held up.
   */
  lockMembershipIntake(family: string): Promise<void>;
  /** Whether main holds an accepted operation's receipt: an exact retry of it is answered as accepted. */
  intakeOperationExists(id: string): Promise<boolean>;
  /** Writes the receipt of an operation the direct intake imported into main, for the retry window (UTC day). */
  recordIntakeReceipt(operation: Rows.IntakeOperation, day: Day, outcome: "published" | "suppressed"): Promise<void>;
  /**
   * Forgets receipts older than `beforeDay`, at most a bounded number per call. A suppressed admission's
   * receipt is kept: main holds no other trace of it once its epoch's spent tokens are purged.
   */
  purgeIntakeReceipts(beforeDay: Day): Promise<void>;
  isTicketSpent(ticketHash: Uint8Array): Promise<boolean>;
  /** In the order given. Returns how many were new: fewer than given means a conflict. */
  insertSpentTickets(rows: readonly { ticketHash: Uint8Array; epochId: string }[]): Promise<number>;
  submissionHashExists(petitionId: string, submissionHash: Uint8Array): Promise<boolean>;
  /** Whether main holds this submission, as its operation's receipt or as its row: both answers in one read. */
  submissionAccepted(operationId: string, petitionId: string, submissionHash: Uint8Array): Promise<boolean>;
  insertSubmission(row: Rows.SubmissionRow): Promise<void>;
  /** The intake import's bulk form, in the order given. */
  insertSubmissions(rows: readonly Rows.SubmissionRow[]): Promise<void>;
  /** Signatures in the public log: what the closed slots show. */
  countLoggedSubmissions(petitionId: string): Promise<number>;
  /** Bounded day counts from the committed public log; no arrival times or signer identifiers. */
  submissionActivity(
    petitionId: string,
    fromDay: string,
    throughDay: string,
  ): Promise<{ day: string; count: number }[]>;
  queueSubmissionsLog(row: Rows.QueuedSubmissionsLogRow): Promise<void>;
  queueSubmissionsLogs(rows: readonly Rows.QueuedSubmissionsLogRow[]): Promise<void>;
  /** Removes and returns the queued entries whose slot ended at or before `closedBy`. */
  takeQueuedSubmissionsLog(closedBy: Date): Promise<Rows.QueuedSubmissionsLogRow[]>;
  /** Takes the per-petition log lock for the rest of the transaction. */
  lockSubmissionsLog(petitionId: string): Promise<Rows.LogEntry | undefined>;
  /** One petition's consecutive entries, already chained. */
  insertSubmissionsLogEntries(rows: readonly Rows.SubmissionsLogRow[]): Promise<void>;
  listSubmissionsLog(petitionId: string, afterSeq: number, limit: number): Promise<Rows.SubmissionsLogRow[]>;
  insertWithdrawalNotice(row: Rows.WithdrawalNoticeRow): Promise<void>;
  /** Notices of the slots closed by `closedBy`. */
  countWithdrawalNotices(petitionId: string, closedBy: Date): Promise<number>;
}

export interface RetrievalStore {
  lastExportNo(petitionId: string): Promise<number>;
  insertRetrieval(row: Rows.StoredRetrievalRow): Promise<void>;
  /** Stamps unstamped submissions and notices with exportNo; returns how many of each. */
  stampExport(petitionId: string, exportNo: number, closedBy: Date): Promise<{ submissions: number; notices: number }>;
  findRetrievalByResumeToken(tokenHash: Uint8Array, now: Date): Promise<Rows.RetrievalRow | undefined>;
  /**
   * One page of the submissions stamped up to `exportNo`, in the order of their record's first log entry, after
   * `after`; `next` is where the following page starts, when there may be one. A smaller `limit` leaves room for
   * notices in the same response.
   */
  exportSubmissionsPage(
    petitionId: string,
    exportNo: number,
    after?: Rows.SubmissionExportCursor,
    limit?: number,
  ): Promise<{ rows: Rows.SubmissionRow[]; next?: Rows.SubmissionExportCursor }>;
  /** One page of the sealed notices stamped in this range, in received day and ID order. */
  exportNoticesPage(
    petitionId: string,
    fromExportNo: number,
    throughExportNo: number,
    after?: Rows.NoticeExportCursor,
  ): Promise<{ rows: Rows.WithdrawalNoticeRow[]; next?: Rows.NoticeExportCursor }>;
  listRetrievals(petitionId: string): Promise<Rows.RetrievalHistoryRow[]>;
  countRetrievals(petitionIds: readonly string[]): Promise<number>;
}

/** The site's record of shared lists; the files themselves are in `SharedFiles`. */
export interface SharedListStore {
  getSharedList(fileId: string): Promise<Rows.SharedListRow | undefined>;
  /** The petition's list in `state`: at most one is live and one uploading. */
  findSharedList(petitionId: string, state: "uploading" | "live"): Promise<Rows.SharedListRow | undefined>;
  /** `findSharedList`, the row then held for the rest of the transaction. */
  lockSharedList(petitionId: string, state: "uploading" | "live"): Promise<Rows.SharedListRow | undefined>;
  /** Whether a list opening's file was ever shared: one live or gone. */
  sharedListOfOpening(petitionId: string, exportNo: number): Promise<boolean>;
  insertSharedList(
    row: Pick<Rows.SharedListRow, "fileId" | "petitionId" | "exportNo" | "allowedBytes" | "expiresOn" | "authorLink">,
  ): Promise<void>;
  /**
   * Counts part `n` stored for an unfinished upload, with `bytes` stored up to its end; false once it is not
   * unfinished. A part counted again, or after a later one, changes nothing.
   */
  recordSharedListPart(fileId: string, n: number, bytes: number): Promise<boolean>;
  /** The petition's list in `state` ends: a live one is gone, an uploading one dropped, and its author's link cleared. */
  endSharedList(petitionId: string, state: "uploading" | "live"): Promise<void>;
  dropSharedList(fileId: string): Promise<void>;
  makeSharedListLive(fileId: string, expiresOn: Day): Promise<void>;
  /** Moves a live, unexpired list's last day. */
  extendSharedList(petitionId: string, today: Day, expiresOn: Day): Promise<boolean>;
  /** Counts one download of a live list whose last day is not before `today`, while fewer than `maximum` were counted. */
  countSharedListDownload(fileId: string, today: Day, maximum: number): Promise<boolean>;
  /** Ended lists whose parts may still be in the store, at most `limit` of them. */
  listUnsweptSharedLists(limit: number): Promise<Rows.SharedListRow[]>;
  /** The store holds none of the list's parts any more: a dropped list is forgotten, a gone one kept with none. */
  forgetSharedListParts(fileId: string): Promise<void>;
}

/**
 * Where shared lists' locked files are kept: an S3-style store the operator may add (`LIST_STORAGE_URL`). Names are
 * the core's (`<fileId>/<part>`); the store holds nothing else.
 */
export interface SharedFiles {
  /** Throws `Busy` when the store cannot keep it now: down, or full. */
  put(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  /** The object's bytes as they arrive; `undefined` when there is none. */
  get(name: string): Promise<ReadableStream<Uint8Array> | undefined>;
  /** Removing what is not there is no error. */
  delete(name: string): Promise<void>;
}

export interface TransparencyStore {
  queueTransparency(row: QueuedTransparencyRow): Promise<void>;
  /** Removes and returns the queued entries whose slot ended at or before `closedBy`. */
  takeQueuedTransparency(closedBy: Date): Promise<QueuedTransparencyRow[]>;
  lockTransparencyLog(): Promise<Rows.LogEntry | undefined>;
  insertTransparencyEntry(row: TransparencyRow): Promise<void>;
  listTransparency(afterSeq: number, limit: number): Promise<TransparencyRow[]>;
  /** The entries of a retired log (`--rescue restart`), which never changes. */
  listRetiredTransparency(generation: number, afterSeq: number, limit: number): Promise<TransparencyRow[]>;
}

export interface GroupStore {
  /** Queues a commitment for the next change unless already in the group; no account is stored with it. */
  insertCommitment(row: { groupId: string; commitment: string }): Promise<boolean>;
  /** `insertCommitment` for many commitments in one statement; returns how many were new. */
  insertCommitments(groupId: string, commitments: string[]): Promise<number>;
  /** Whether the commitment is in the group, applied or pending. */
  hasCommitment(groupId: string, commitment: string): Promise<boolean>;
  /**
   * Those of `commitments` the group holds, in one read, each with the change that added it (null while it
   * waits for one).
   */
  commitmentBatches(groupId: string, commitments: readonly string[]): Promise<Map<string, number | null>>;
  /** A family's generations, newest first. */
  listGroupGenerations(family: string): Promise<Rows.GroupGeneration[]>;
  /** Locks a family's generations for the rest of the transaction. */
  lockGroupFamily(family: string): Promise<void>;
  /** Opens a new generation, with the administrator's private evidence. */
  openGroupGeneration(row: Rows.GroupGeneration, startedBy: string, evidence: string): Promise<void>;
  /** Starts a generation's overlap: it closes at `overlapUntil`, or when the next one reaches `closeAtSize`. */
  setGroupOverlap(groupId: string, overlapUntil: Date, closeAtSize: number | null): Promise<void>;
  closeGroupGeneration(groupId: string, closedAt: Date): Promise<void>;
  /** Assigns all pending additions to `batchNo`; returns whether anything changed. */
  assignPendingToBatch(groupId: string, batchNo: number): Promise<boolean>;
  /** The leaves of batches after `afterBatch` through `throughBatch`, grouped by batch. */
  listCommitmentBatches(groupId: string, afterBatch: number, throughBatch: number): Promise<Rows.CommitmentBatch[]>;
  /** Every leaf in tree order, with the batch that added it; with `throughBatch`, the tree at that batch. */
  listGroupLeaves(groupId: string, throughBatch?: number): Promise<Rows.GroupLeaf[]>;
  /** Writes a root. With `edge`, the tree's right edge at it (tree-edge.ts): the root before it gives its own up. */
  insertGroupRoot(row: Rows.GroupRootRow, edge?: readonly string[]): Promise<void>;
  /** The right edge written with a root, while it is the newest written with one. */
  groupRootEdge(groupId: string, batchNo: number): Promise<string[] | undefined>;
  /** The newest root; with `closedBy`, the newest whose slot ended at or before that time. */
  latestGroupRoot(groupId: string, closedBy?: Date): Promise<Rows.GroupRootRow | undefined>;
  /** The change that added `commitment`, if it is in the group. */
  findCommitmentBatch(groupId: string, commitment: string): Promise<number | undefined>;
  findGroupRoot(groupId: string, root: string): Promise<Rows.GroupRootRow | undefined>;
  getGroupRoot(groupId: string, batchNo: number): Promise<Rows.GroupRootRow | undefined>;
  /** Places taken in the group's tree. */
  countGroupLeaves(groupId: string): Promise<number>;
  /** Locks the group for the rest of the transaction: its changes and their numbers never interleave. */
  lockGroup(groupId: string): Promise<void>;
  /** The newest logged root. */
  lastLoggedGroupRoot(groupId: string): Promise<Rows.GroupRootRow | undefined>;
  /** Roots not yet covered by a log entry, oldest first. */
  listUnloggedGroupRoots(groupId: string): Promise<Rows.GroupRootRow[]>;
  markGroupRootsLogged(groupId: string, upToBatch: number): Promise<void>;
  /** The changes numbered `afterBatch + 1` to `throughBatch` (at most `limit` of them), oldest first. */
  listGroupOperations(
    groupId: string,
    afterBatch: number,
    throughBatch: number,
    limit: number,
  ): Promise<Rows.GroupOperation[]>;
}

export interface TicketStore {
  listTicketKeys(): Promise<Rows.TicketKeyRow[]>;
  getTicketKey(epochId: string): Promise<Rows.TicketKeyRow | undefined>;
  insertTicketKey(row: Rows.TicketKeyRow): Promise<void>;
  /** Destroys the private key and purges the epoch's spent tickets. */
  destroyTicketKey(epochId: string): Promise<void>;
  /**
   * Records a slot's weekly allowance: "new" the first time, "same" for an exact retry (same batch),
   * "other" when the tag already collected a different batch. Purged with the epoch's key.
   */
  spendAllowance(epochId: string, tagHash: Uint8Array, batchHash: Uint8Array): Promise<"new" | "same" | "other">;
  /** The batch a slot already spent this epoch, if any. */
  spentAllowanceBatch(epochId: string, tagHash: Uint8Array): Promise<Uint8Array | undefined>;
  /** Records a spent admission token; false if it was spent before. Purged with the epoch's key. */
  spendAdmission(tokenHash: Uint8Array, epochId: string): Promise<boolean>;
  isAdmissionSpent(tokenHash: Uint8Array): Promise<boolean>;
  /**
   * Reserves one of the day's group places (the "admission" budget) if fewer than `maximum` are taken. Call
   * with the membership intake lock held. An exact retry uses its place for that day.
   */
  reserveMigrationPlace(operationKey: Uint8Array, day: Day, maximum: number): Promise<boolean>;
  /** The request a guest link's mailbox capsule already admitted, by the capsule's hash. */
  getAdmissionUpgrade(capsuleHash: Uint8Array): Promise<{ blindedHash: Uint8Array; epochId: string } | undefined>;
  /** Records a capsule's one admission; kept until `expiresAt`. */
  insertAdmissionUpgrade(row: {
    capsuleHash: Uint8Array;
    blindedHash: Uint8Array;
    epochId: string;
    expiresAt: Date;
  }): Promise<void>;
  /** The email requests' issuance retry cache. */
  getCachedIssuance(requestFingerprint: Uint8Array, now: Date): Promise<Rows.CachedIssuanceRow | undefined>;
  putCachedIssuance(row: Rows.CachedIssuanceRow & { requestFingerprint: Uint8Array; expiresAt: Date }): Promise<void>;
}

export interface SupportStore {
  getSiteLimits(): Promise<Rows.SiteLimits>;
  /** The single limits row, held for the rest of the transaction. */
  lockSiteLimits(): Promise<Rows.SiteLimits>;
  setSiteLimits(limits: Rows.SiteLimits): Promise<void>;
  insertLimitChange(row: Rows.LimitChangeRow): Promise<void>;
  findLimitChangeByNonce(nonceHash: Uint8Array): Promise<Rows.LimitChangeRow | undefined>;
  listLimitChanges(limit: number): Promise<Rows.LimitChangeRow[]>;
  countPublicationsOn(day: Day): Promise<number>;
  /** False (nothing stored) when `maximum` unexpired challenges already exist. */
  insertChallenge(
    row: { challengeHash: Uint8Array; purpose: ChallengePurpose; expiresAt: Date },
    now: Date,
    maximum: number,
  ): Promise<boolean>;
  /** Single use: deletes and returns true when present, unexpired and for this purpose. */
  consumeChallenge(
    challengeHash: Uint8Array,
    purpose: ChallengePurpose,
    now: Date,
    reservationBinding?: Uint8Array,
  ): Promise<boolean>;
  /** Whether `consumeChallenge` would find it: read before a costly check, which a made-up challenge must not buy. */
  challengeLive(challengeHash: Uint8Array, purpose: ChallengePurpose, now: Date): Promise<boolean>;
  reserveWithdrawalChallenge(hash: Uint8Array, binding: Uint8Array, now: Date): Promise<boolean>;
  lockWithdrawalChallenge(hash: Uint8Array, binding: Uint8Array, now: Date): Promise<boolean>;
  releaseWithdrawalChallenge(hash: Uint8Array, binding: Uint8Array): Promise<void>;
  enqueueEmail(row: Rows.EmailQueueRow): Promise<void>;
  /** Rows whose send slot has come, not expired and not claimed by another sender, claimed until `until`. */
  claimDueEmails(now: Date, limit: number, until: Date): Promise<Rows.EmailQueueRow[]>;
  deleteEmail(id: string): Promise<void>;
  /** Transaction-scoped locks: retry identity, mailbox quota, then any domain quota. */
  lockEmailIssuance(requestFingerprint: Uint8Array, rateKey: Uint8Array, domainRateKey?: Uint8Array): Promise<void>;
  insertReport(row: Rows.ReportRow): Promise<void>;
  listReports(filter: { status?: Rows.ReportStatus; petitionId?: string }): Promise<Rows.ReportView[]>;
  setReportStatus(id: string, status: Rows.ReportStatus, day: Day): Promise<boolean>;
  /** Open and in-review reports of a petition point to the action taken on it. */
  linkReportsToAction(petitionId: string, actionId: string): Promise<void>;
  /** For the content-free alert: how many reports are open, and since when. */
  summarizeOpenReports(): Promise<{ count: number; oldestDay: Day | null }>;
  /** The database's size on disk, for the daily capacity line. */
  databaseBytes(): Promise<number>;
  /** Report text is personal data: closed reports go after the retention period. */
  purgeClosedReports(closedBefore: Day): Promise<void>;
  /**
   * Housekeeping: expired challenges, issuance cache, expired queued emails, the withdrawal places of days before
   * `today` (the site's day, which the database cannot work out from its own clock), and shared lists past their
   * last day, which end.
   */
  purgeExpired(now: Date, today: Day): Promise<void>;
}

/** The counters behind every quota and cap (budgets.ts). */
export interface BudgetStore {
  /** Units of `key`'s budget spent on `day` and, with `sinceDay`, on the days from it up to `day`. */
  budgetSpent(budget: Budget, key: Uint8Array, day: Day, sinceDay?: Day): Promise<number>;
  /**
   * Spends one unit of `key`'s budget on `day`. With a `maximum`, only while fewer are spent that day: false
   * when it is used up. One statement, so spends made at the same time never pass the maximum together.
   */
  spendBudget(budget: Budget, key: Uint8Array, day: Day, maximum?: number): Promise<boolean>;
  /** The key that spent the most of a budget on `day`. */
  topBudgetSpender(budget: Budget, day: Day): Promise<{ key: Uint8Array; spent: number } | undefined>;
  /** Forgets what was spent, and the migration places reserved, before `beforeDay`. */
  purgeBudgets(beforeDay: Day): Promise<void>;
}

export interface AccountStore {
  insertAccount(row: Rows.AccountRow): Promise<void>;
  getAccount(id: string): Promise<Rows.AccountRow | undefined>;
  deleteAccount(id: string): Promise<void>;
  /** Tombstone: a keyed MAC of a deleted account's id, so it can never be registered again. */
  insertDeletedAccount(accountMac: Uint8Array): Promise<void>;
  deletedAccountExists(accountMac: Uint8Array): Promise<boolean>;
  /** New accounts on one day (the site-wide daily cap). */
  countAccountsCreatedOn(day: Day): Promise<number>;
  insertCredential(row: Rows.CredentialRow): Promise<void>;
  getCredential(id: string): Promise<Rows.CredentialRow | undefined>;
  listCredentials(accountId: string): Promise<Rows.CredentialRow[]>;
  /**
   * Whether an assertion's counter is acceptable (WebAuthn 7.2), recording it when it moves forward. A passkey's
   * counter only goes up: one behind the stored value is a copied authenticator. At the stored value it passes
   * only for a passkey that keeps no counter (zero) or for the very assertion that set it (`assertion`, the
   * hash of what was signed), sent again: an exact retry, which each action answers by its challenge.
   */
  acceptCredentialCounter(id: string, counter: number, assertion: Uint8Array): Promise<boolean>;
  deleteCredential(id: string): Promise<void>;
  /** Locks the account row for the rest of the transaction (credential removal). */
  lockAccount(id: string): Promise<Rows.AccountRow | undefined>;
  getKeyring(accountId: string): Promise<Rows.KeyringRow | undefined>;
  /** Create-only: false (reason) when a keyring already exists or a wrap names no credential of the account. */
  createKeyring(row: Rows.KeyringRow): Promise<Rows.KeyringWrite>;
  /** Atomic compare-and-update on the whole keyring row. */
  updateKeyring(accountId: string, expectedRevision: number, change: Rows.KeyringChange): Promise<Rows.KeyringWrite>;
  /** Drops one passkey's wrap and bumps the revision, so writers built on the old state fail. */
  removePasskeyWrap(accountId: string, credentialId: string, day: Day): Promise<void>;
  findKeyringByRecoveryKey(publicKey: Uint8Array): Promise<Rows.KeyringRow | undefined>;

  getBlob(kind: BlobKind, accountId: string, blobId: string): Promise<Rows.StoredBlob | undefined>;
  listBlobIds(kind: BlobKind, accountId: string): Promise<string[]>;
  /**
   * Conditional write: `expected` is the revision the writer read, null to create only, or "any"
   * (drafts, single-writer). Returns the new revision, or undefined on a mismatch.
   */
  putBlob(
    kind: BlobKind,
    accountId: string,
    blobId: string,
    data: Uint8Array,
    day: Day,
    expected: number | null | "any",
  ): Promise<number | undefined>;
  deleteBlob(kind: BlobKind, accountId: string, blobId: string): Promise<void>;
  getProfileByHandle(handle: string): Promise<Rows.AuthorProfileRow | undefined>;
  getProfileByAccount(accountId: string): Promise<Rows.AuthorProfileRow | undefined>;
  putProfile(row: Rows.AuthorProfileRow): Promise<void>;
  deleteProfile(accountId: string): Promise<void>;
}

export interface StorageOperations
  extends
    PetitionStore,
    SubmissionStore,
    RetrievalStore,
    SharedListStore,
    TransparencyStore,
    GroupStore,
    TicketStore,
    SupportStore,
    BudgetStore,
    AccountStore {}

export interface Storage extends StorageOperations {
  /**
   * Runs `work` in one serialisable-enough transaction (READ COMMITTED plus explicit row locks). When `work`
   * returns a refusal (a Result with `ok: false`) the transaction rolls back and the refusal is returned.
   */
  transaction<T>(work: (transaction: StorageOperations) => Promise<T>): Promise<T>;
  /** How many transactions run at a time; more wait for one to end. */
  readonly transactionsAtOnce: number;
  /** Runs `work` while holding a cluster-wide advisory lock; skips when another holder has it. */
  withAdvisoryLock<T>(name: string, work: () => Promise<T>): Promise<T | undefined>;
}

/** Archive I/O, including the facts the ordinary write methods assign themselves. */
export interface ArchiveStore {
  /** A row that cannot be read as a record is left out and given to `onBadRow`; without it, the read fails. */
  read<K extends ArchiveKind>(kind: K, onBadRow?: (error: unknown) => void): AsyncIterable<ArchiveRecords[K]>;
  blobRevision(): Promise<number>;
  holdsData(): Promise<boolean>;
  /** Empties the archive's tables, those it resets and `moduleTables` in one statement, so references between them do not refuse it. */
  clear(moduleTables: readonly string[]): Promise<void>;
  restoreGroup(row: ArchiveRecords["group"]): Promise<void>;
  restoreReport(row: ArchiveRecords["report"]): Promise<void>;
  restoreBlob(row: ArchiveRecords["blob"]): Promise<void>;
  restoreRetiredLogEntry(row: ArchiveRecords["retiredLog"]): Promise<void>;
  advanceBlobRevisions(revision: number): Promise<void>;
}
