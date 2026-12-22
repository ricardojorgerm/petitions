// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Row shapes shared by the Storage port and its adapters. Dates are days, identifiers random UUIDs, binary values
 * `Uint8Array`. No row holds an IP address or a nullifier in clear, and submission rows hold no account.
 */
import type { REPORT_STATUSES } from "./constants.ts";
import type { Day } from "./dates.ts";
import type { KeyPurpose } from "./key-purposes.ts";
import type { LifecycleFacts } from "./lifecycle.ts";
import type { Goals } from "./schemas.ts";
import type { ModerationAction, ModerationActor, ModerationState } from "./visibility.ts";

export interface PrivateKeyWrap {
  wrapId: string;
  wrapped: string; // base64url
}

export interface ReviewedCount {
  count: number;
  day: Day;
}

export interface PetitionRow extends LifecycleFacts {
  id: string;
  slug: string;
  currentVersionHash: Uint8Array;
  authorAccountId: string;
  petitionPublicKey: Uint8Array;
  eligibleGroup: string;
  /** The signed document accepts guest signatures (`guestSignatures: true`). */
  guestSignatures: boolean;
  locale: string;
  title: string;
  summary: string;
  recipient: string;
  goals: Goals;
  privateKeyWraps: PrivateKeyWrap[];
  reviewedCount: ReviewedCount | null;
  /** Set only by moderation actions; a new petition has `NO_MODERATION`. */
  moderation: ModerationState;
}

export interface PetitionVersionRow {
  petitionId: string;
  versionHash: Uint8Array;
  /** JCS of D, exactly as hashed; `null` once the site erased the text of a removed petition. */
  document: string | null;
  /** JSON: publish assertion evidence, undertaking hash, author record hashes. */
  publishEvidence: string;
  day: Day;
}

export interface PublishEvidence {
  assertion: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    credentialId: string;
  };
  undertakingHash: string;
  authorCiphertextHash: string;
  authorStatementHash: string;
}

/** The evidence a version was published with, from its stored JSON. */
export const parsePublishEvidence = (version: { publishEvidence: string }) =>
  JSON.parse(version.publishEvidence) as PublishEvidence;

export interface PetitionSummary {
  id: string;
  slug: string;
  title: string;
  summary: string;
  state: LifecycleFacts["state"];
  closesOn: Day;
  adhesionEndsOn: Day | null;
  publishedOn: Day | null;
  submissionCount: number;
  /** Listings show only public petitions; the author's own list shows every state. */
  moderation: ModerationState;
  /** Signatures received in the last three complete days, from Explore's snapshot (0 when not in it). */
  receivedRecently?: number;
  /** The language the petition was written in, so listings can mark its title and summary. */
  locale?: string;
  /** The author's goals, so listings can show progress towards the next one. */
  milestones?: readonly number[];
}

export interface SubmissionRow {
  id: string;
  petitionId: string;
  versionHash: Uint8Array;
  ciphertext: Uint8Array;
  sealedStatement: Uint8Array;
  submissionHash: Uint8Array;
  exportNo: number | null;
  receivedDay: Day;
}

/** Where a page of an export's submissions starts: after this log position and submission. */
export interface SubmissionExportCursor {
  seq: number;
  id: string;
}

/** Where a page of an export's withdrawal notices starts. */
export interface NoticeExportCursor {
  day: Day;
  id: string;
}

export type ExportCursor = { submissions: SubmissionExportCursor } | { notices: NoticeExportCursor };

export interface WithdrawalNoticeRow {
  id: string;
  petitionId: string;
  sealedStatement: Uint8Array;
  exportNo: number | null;
  receivedDay: Day;
  /** The slot of the public clock it came in; public once that slot has closed. */
  slotNo: number;
  slotMinutes: number;
}

export interface LogEntry {
  seq: number;
  entryHash: Uint8Array;
}

export interface SubmissionsLogRow extends LogEntry {
  petitionId: string;
  ciphertextHash: Uint8Array;
  day: Day;
}

/** Every operational limit; the caps on accounts and publications may be off (null). */
export interface LimitValues {
  accountsPerDay: number | null;
  publicationsPerDay: number | null;
  admissionsPerDay: number;
  /** Each email domain's daily share: of admission places, and of signing-ticket emails (members' and guests'). */
  admissionsPerDomainPerDay: number;
  /** Providers limited per mailbox only, not by the domain share. */
  exemptDomains: string[];
  emailAdmissionsPerAddressPerWeek: number;
  emailsPerAddressPerWeek: number;
  /**
   * Whether guest signing emails are issued. Off stops new ones only: links already sent still complete,
   * and guest withdrawals always work.
   */
  guestSignatures: boolean;
  /** Guest signing emails per day, site-wide. */
  guestTicketsPerDay: number;
  /** Guest signing emails per mailbox per week, within the shared send quota. */
  guestTicketsPerAddressPerWeek: number;
  requestsPerIpPerMinute: number;
  maxOutstandingChallenges: number;
  /**
   * The time zone whose midnight starts the site's day (an IANA name such as "Europe/Lisbon"). Only the
   * calendar day follows it: slots, epochs and expiries count UTC time.
   */
  timeZone: string;
  /** The protocol parameters for the next ticket epoch made (they never change mid-epoch). */
  nextProtocol: ProtocolParameters;
}

/** The administrator's values, over the defaults; empty before the first change. */
export interface SiteLimits {
  values: Partial<LimitValues>;
  revision: number;
}

/** Private evidence of one change to the limits. */
export interface LimitChangeRow {
  id: string;
  values: Partial<LimitValues>;
  revision: number;
  credentialId: string;
  evidence: string;
  day: Day;
  nonceHash: Uint8Array | null;
  requestHash: Uint8Array | null;
}

/** Private evidence of one moderation action. Never public. */
export interface ModerationActionRow {
  id: string;
  petitionId: string;
  action: ModerationAction;
  category: string | null;
  policyVersion: string;
  note: string;
  actor: ModerationActor;
  /** The passkey a person acted under; `null` for an automated check (the database checks the pair). */
  credentialId: string | null;
  evidence: string;
  revision: number;
  day: Day;
  /** For exact retries through the administration API: the consumed nonce and the whole request. */
  nonceHash: Uint8Array | null;
  requestHash: Uint8Array | null;
}

/** The one administrator account. */
export interface AdministratorRow {
  accountId: string;
  /** True until the printed recovery code has been replaced in a browser. */
  setupPending: boolean;
  setupExpiresAt: Date | null;
}

export interface QueuedSubmissionsLogRow {
  /**
   * The signer's submission the entry is for: a copy of a logged record is exported only once its own entry
   * is. The author's signature has no copy before it, and an archive's queued entry names none.
   */
  submissionId?: string;
  petitionId: string;
  ciphertextHash: Uint8Array;
  slotNo: number;
  slotMinutes: number;
  day: Day;
}

export interface PetitionChangeRow {
  petitionId: string;
  seq: number;
  day: Day;
  kind: string;
  /** JSON content that the author signed. */
  content: string;
  /** JSON: the assertion evidence, or `{ by }` naming the scheduler or a moderation action. */
  evidence: string;
}

export type RetrievalKind = "full" | "supplementary";

export interface RetrievalRow {
  petitionId: string;
  exportNo: number;
  kind: RetrievalKind;
  submissionCount: number;
  noticeCount: number;
  /** Supplementary lists: the earlier rows served with it (0 otherwise). */
  comparisonCount: number;
  authorAssertion: string;
  resumeTokenHash: Uint8Array;
  resumeExpires: Date;
  day: Day;
}

/** A shared list: `uploading`, then `live`; a live one ends `gone` and an unfinished one `dropped`. */
export type SharedListState = "uploading" | "live" | "gone" | "dropped";

/** A list shared as a link: what the site knows of a locked file it keeps. */
export interface SharedListRow {
  fileId: string;
  petitionId: string;
  /** The list opening (retrieval) it was drawn from. */
  exportNo: number;
  /** The bytes stored so far: the locked file's size once it is live. */
  bytes: number;
  /** The most the list's opening may make. */
  allowedBytes: number;
  partsStored: number;
  state: SharedListState;
  downloads: number;
  /** The last day it may be downloaded (`live`) or uploaded (`uploading`). */
  expiresOn: Day;
  /** The author's own copy of the link, encrypted in their browser; null once it ended. */
  authorLink: string | null;
}

/** A retrieval as its history shows it: what was delivered and when, without the author's resume token. */
export type RetrievalHistoryRow = Omit<RetrievalRow, "resumeTokenHash" | "resumeExpires">;

/** A retrieval as stored: its resume token and expiry are cleared together, once expired or erased. */
export type StoredRetrievalRow = RetrievalHistoryRow &
  ({ resumeTokenHash: Uint8Array; resumeExpires: Date } | { resumeTokenHash: null; resumeExpires: null });

/**
 * One generation of a group family: "members" first, then "members.2" and so on. A renewal
 * opens the next beside the current one; the older one closes whole after its overlap.
 */
export interface GroupGeneration {
  groupId: string;
  family: string;
  generation: number;
  openedAt: Date;
  /** Set when a renewal starts: the older generation closes at this time at the latest. */
  overlapUntil: Date | null;
  /** Or once the newer generation's logged members reach this many. */
  closeAtSize: number | null;
  closedAt: Date | null;
}

export interface GroupRootRow {
  groupId: string;
  batchNo: number;
  root: string;
  size: number;
  /**
   * The slot of the public clock the change was made in: no time finer than the slot. Slot `n`
   * starts `n × slotMinutes` minutes after the Unix epoch, with the slot length then in force.
   */
  slotNo: number;
  slotMinutes: number;
  /** Covered by a `group-roots` transparency entry. */
  logged?: boolean;
}

/** One numbered change to a group, as replayed by the monitor and the browser. */
export interface GroupOperation {
  batchNo: number;
  /** Commitments added, in arrival order. */
  added: string[];
  root: string;
  size: number;
  slotNo: number;
}

export interface GroupLeaf {
  commitment: string;
  batchNo: number;
}

export interface CommitmentBatch {
  batchNo: number;
  /** In tree order. */
  commitments: string[];
}

/** One of an epoch's keys: its public half, and its private half sealed with the server secret box. */
export interface EpochKey {
  publicKeySpki: Uint8Array;
  /** Null once the epoch's keys are destroyed, or when the epoch was restored without them. */
  privateKeySealed: Uint8Array | null;
}

export interface TicketKeyRow {
  epochId: string;
  issueFrom: Date;
  issueUntil: Date;
  redeemUntil: Date;
  /**
   * Whether the epoch's private keys are gone: destroyed when its redemption ended, or never restored. A
   * destroyed epoch signs and redeems nothing, whatever its keys still hold.
   */
  destroyed: boolean;
  /** One key per purpose, never shared between purposes (see `services/membership/epoch-keys.ts`). */
  keys: Record<KeyPurpose, EpochKey>;
  /** The protocol parameters in force during this epoch, announced with its key. */
  protocol: EpochProtocol;
}

/** An epoch's protocol: the parameters in force, and the modulus size of every key it holds. */
export interface EpochProtocol extends ProtocolParameters {
  ticketKeyBits: number;
}

/**
 * The protocol parameters: administrator controls that change only at a ticket epoch boundary,
 * fixed for each epoch and announced in its `ticket-key` entry.
 */
export interface ProtocolParameters {
  anonymityFloor: number;
  slotMinutes: number;
  ticketsPerDevicePerWeek: number;
  ticketSlotsPerAccount: number;
}

/** A retry-cache entry for an email request: it keeps no signature (that travels only in the email). */
export type CachedIssuanceRow = { epochId: string };

export interface EmailQueueRow {
  id: string;
  sendAfter: Date;
  /** After this the email is useless (pending signature gone or epoch closed); unsent rows are deleted. */
  expiresAt: Date;
  sealedMessage: Uint8Array;
}

export interface AccountRow {
  id: string;
  /** Random WebAuthn user handle, the same for every passkey of the account. */
  userHandle: Uint8Array;
  createdDay: Day;
}

export interface CredentialRow {
  id: string; // base64url credential id
  accountId: string;
  publicKey: Uint8Array; // COSE_Key
  counter: number;
  /**
   * What the passkey signed in the assertion `counter` came from (a hash). Only that same assertion, sent
   * again, is accepted at an equal counter. Absent until a counting passkey has signed here.
   */
  counterAssertion?: Uint8Array;
  transports: string[];
  prfCapable: boolean;
  createdDay: Day;
}

/** A recovery code's keys, replaced together: the AMK wrapped under its key, and its layered sign-in key. */
export interface RecoveryKeys {
  wrap: string;
  publicKey: Uint8Array;
}

export interface KeyringRow {
  accountId: string;
  encryptedKeyring: Uint8Array;
  /** Credential id → AMK wrapped under that passkey's KEK; a passkey without PRF has none. */
  passkeyWraps: Record<string, string>;
  recovery: RecoveryKeys;
  /** Layered key (Ed25519 and ML-DSA-44) derived from the AMK that signs every keyring write, registered when the keyring is made. */
  writePublicKey: Uint8Array;
  updatedDay: Day;
  /** Incremented on every write; writers name the revision they built on. */
  revision: number;
}

/** A conditional keyring write. Passkey wraps listed here are added or replaced; each must name a current credential. */
export interface KeyringChange {
  encryptedKeyring?: Uint8Array;
  passkeyWraps?: Record<string, string>;
  /** A new recovery code. */
  recovery?: RecoveryKeys;
  writePublicKey?: Uint8Array;
  day: Day;
}

export type KeyringWrite = { ok: true; revision: number } | { ok: false; reason: "conflict" | "unknown-wrap" };

export interface StoredBlob {
  data: Uint8Array;
  revision: number;
}

export interface AuthorProfileRow {
  accountId: string;
  handle: string;
  displayName: string;
  bio: string;
  website: string;
  /** Contact provided by the profile owner; required when saving a profile. */
  contact?: string;
  contactRelay: boolean;
  memberSince: Day;
}

export interface ReportRow {
  id: string;
  petitionId: string | null;
  reason: string;
  details: string;
  day: Day;
  /** A review request filed by the petition's author from their account. */
  fromAuthor: boolean;
}

export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** A report as the administrator's queue shows it. Report text is untrusted. */
export interface ReportView extends Required<ReportRow> {
  status: ReportStatus;
  closedOn: Day | null;
  actionId: string | null;
  petitionSlug: string | null;
}

interface OperationSlot {
  id: string;
  slotNo: number;
  slotMinutes: number;
}

/** A change to a group as its service asks for it: an admission (its token spent with it), or a move. */
export type GroupChangeRequest = OperationSlot &
  (
    | { kind: "admission"; groupId: string; commitment: string; tokenHash: Uint8Array; epochId: string }
    | { kind: "migration"; groupId: string; commitment: string }
  );

/** A group change as the intake accepts it: with the root it reserved, which main then takes exactly. */
export type GroupIntakeOperation = GroupChangeRequest & { groupRoot: GroupRootRow };

/** One accepted anonymous operation, as an intake holds it and publication imports it into main. */
export type IntakeOperation =
  | GroupIntakeOperation
  | (OperationSlot &
      (
        | {
            kind: "submission";
            row: SubmissionRow;
            ticketHash: Uint8Array;
            epochId: string;
            ciphertextHash: Uint8Array;
          }
        | { kind: "withdrawal"; row: WithdrawalNoticeRow; rateTag?: Uint8Array }
      ));
