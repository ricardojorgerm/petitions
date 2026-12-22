// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What each kind of transparency log entry says (docs/protocol.md#3-public-clock-group-replay-and-renewal): every entry
 * chains one canonical JSON body `{ kind, petitionId, day, data }`, with its kind's values under `data`.
 */
import { chainedTransparencyPayload } from "@petitions/crypto";
import type { Day } from "./dates.ts";
import { KEY_PURPOSES, keyName, type KeyPurpose } from "./key-purposes.ts";
import type { AuthorTransition, PetitionState, TransitionRequest } from "./lifecycle.ts";
import type { EpochProtocol, LimitValues, LogEntry, RetrievalKind } from "./rows.ts";
import type { ModerationAction } from "./visibility.ts";

/** An epoch's window, as every announcement of one of its keys carries it (ISO instants). */
export interface AnnouncedWindow {
  epochId: string;
  issueFrom: string;
  issueUntil: string;
  redeemUntil: string;
}

/** A key's announcement: the epoch's window and the SHA-256 (hex) of the key's SPKI. */
export interface KeyAnnouncement extends AnnouncedWindow {
  publicKeyHash: string;
}

/** A change entry, discriminated by `form`. */
export type ChangePayload =
  /** A lifecycle transition: what the author or the schedule asked for, and the state it left the petition in. */
  | {
      form: "transition";
      change: TransitionRequest["kind"];
      content: AuthorTransition | { by: "schedule" | "recovery" };
      state: PetitionState;
    }
  /**
   * A change whose content stays off the immutable log (an author's statement, its removal, the goals, or a
   * module's own change): its kind and the SHA-256 (hex) of the content recorded in the petition's history.
   */
  | { form: "hashed"; change: string; contentHash: string };

/** A payload's type, as a value its kind can be listed by: the object itself is empty. */
const payload = <T>() => ({}) as T;

/** The values each kind of entry carries under `data`: an entry of any other kind is not read. */
const PAYLOADS = {
  ...(Object.fromEntries(KEY_PURPOSES.map((purpose) => [keyName(purpose), payload()])) as Record<
    `${KeyPurpose}-key`,
    KeyAnnouncement
  >),
  /** The author's signature over the petition's version, which anyone can check against the document. */
  publish: payload<{
    versionHash: string;
    credentialPublicKey: string;
    undertakingHash: string;
    authorCiphertextHash: string;
    authorStatementHash: string;
    assertion: { authenticatorData: string; clientDataJSON: string; signature: string; credentialId: string };
  }>(),
  change: payload<ChangePayload>(),
  /** An export the author made: how many signatures it delivered and, for a supplementary one, compared. */
  retrieval: payload<
    { exportNo: number; submissionCount: number } & (
      { kind: Exclude<RetrievalKind, "supplementary"> } | { kind: "supplementary"; comparisonCount: number }
    )
  >(),
  /** The ticket key's announcement also fixes the protocol parameters of its epoch. */
  "ticket-key": payload<KeyAnnouncement & { protocol: EpochProtocol }>(),
  "reviewed-count": payload<{ count: number }>(),
  /** What the site did, and why: never a note or a person. */
  moderation: payload<{ action: ModerationAction; category: string | null; automated?: true }>(),
  /** One slot's roots of a group: the batches they cover, chained from the last logged root. */
  "group-roots": payload<{
    groupId: string;
    slot: number;
    slotMinutes: number;
    firstBatch: number;
    lastBatch: number;
    previousRoot: string;
    operationsHash: string;
    finalRoot: string;
    size: number;
  }>(),
  limits: payload<LimitValues>(),
  "group-renewal": payload<{
    family: string;
    closing: string;
    opened: string;
    generation: number;
    closesBy: Day;
    closeAtSize: number | null;
  }>(),
  "group-closed": payload<{
    family: string;
    groupId: string;
    lastBatch: number;
    finalRoot: string;
    size: number;
    reason: "date" | "size";
  }>(),
  /**
   * The instance was restored from an archive with rescue options: the archive's digest and release, the entry it
   * follows, and the rescue options that kept something. The entries after it announce again what they kept. It
   * follows the entry before it or, as a log's first entry after a restart, the last entry of the retired log
   * `retiredGeneration` (`/api/transparency/retired`).
   */
  recovered: payload<{
    archiveDigest: string;
    archiveRelease?: string;
    previousHead: string;
    previousSeq: number;
    retiredGeneration?: number;
    rescues: string[];
  }>(),
};

export type TransparencyPayloads = typeof PAYLOADS;
export type TransparencyKind = keyof TransparencyPayloads;
export const TRANSPARENCY_KINDS = Object.keys(PAYLOADS) as [TransparencyKind, ...TransparencyKind[]];

/** The body an entry of `kind` chains, as its writer makes it. */
export interface TransparencyBody<K extends TransparencyKind = TransparencyKind> {
  kind: K;
  petitionId: string | null;
  day: Day;
  data: TransparencyPayloads[K];
}

/** An entry as its writer makes it, before it is given its day. */
export type Announcement = { [K in TransparencyKind]: Omit<TransparencyBody<K>, "day"> }[TransparencyKind];

/** Each field of a payload as a reader receives it from the site: named, but of a type still to be checked. */
type Unchecked<T> = T extends unknown ? { readonly [P in keyof T]?: unknown } : never;

/**
 * A logged entry as a reader sees it: its kind known, its values named by the payload types but each checked
 * where it is used, since the site that serves the log could have chained anything.
 */
export type LoggedTransparency = {
  [K in TransparencyKind]: {
    kind: K;
    petitionId: string | null;
    day: string;
    data: Unchecked<TransparencyPayloads[K]>;
  };
}[TransparencyKind];

/** An entry's chained body, when it is of a known kind and its outer kind and petition say what it says. */
export function readTransparency(entry: {
  kind: string;
  petitionId: string | null;
  payload: string;
}): LoggedTransparency | undefined {
  const body = chainedTransparencyPayload(entry);
  return body && Object.hasOwn(PAYLOADS, body.kind) ? (body as LoggedTransparency) : undefined;
}

/** Whether an announced epoch issues at `at`: from its start, until (not at) its end. */
export const issuesAt = (window: Unchecked<AnnouncedWindow>, at: Date): boolean =>
  Date.parse(String(window.issueFrom)) <= at.getTime() && at.getTime() < Date.parse(String(window.issueUntil));

/** Whether two statements of an epoch's issuing window, announced or served, are one. */
export const sameIssuingWindow = (one: Unchecked<AnnouncedWindow>, other: Unchecked<AnnouncedWindow>): boolean =>
  one.epochId === other.epochId && one.issueFrom === other.issueFrom && one.issueUntil === other.issueUntil;

/**
 * A log entry waiting for its slot to close: it carries only its slot, and is appended at the
 * boundary with the slot's other entries, sorted by hash, never in arrival order.
 */
export interface QueuedTransparencyRow {
  /** Present when restoring a queued entry from an archive. */
  id?: string;
  slotNo: number;
  slotMinutes: number;
  day: Day;
  kind: TransparencyKind;
  petitionId: string | null;
  /** JCS of the entry payload, exactly as it will be hashed. */
  payload: string;
}

export interface TransparencyRow extends LogEntry {
  day: Day;
  /** One of `TRANSPARENCY_KINDS` or an unknown kind preserved from an archive without decoding its payload. */
  kind: string;
  petitionId: string | null;
  /** JCS of the entry payload, exactly as hashed. */
  payload: string;
}
