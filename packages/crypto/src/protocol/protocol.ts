// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Protocol derivations shared by browser and server: the labelled hashes, the signed petition document and its
 * publish evidence, the reference code and the transparency-entry payload. The browser computes them to build
 * requests and the server recomputes them to check requests; one module keeps both sides equal byte for byte.
 */
import { documentHash } from "@petitions/sealed-forms";
import { creatorChallenge, verifyCreator, type CreatorVerifier } from "@petitions/sealed-forms/signed";
import { answerMessage, answerScope, retractionMessage } from "@petitions/sealed-forms/unique/binding";
import {
  canonicalBytes,
  concatBytes,
  fromHex,
  labelledHash,
  sha256,
  toHex,
  utf8,
} from "@petitions/sealed-forms/primitives";
import { LABELS } from "./labels.ts";

export const PETITION_DOCUMENT_SCHEMA = "petitions/petition-document/v2";

/** A SHA-256 hash as lowercase hex, the one spelling every stored hash has. */
export const HEX_256 = /^[0-9a-f]{64}$/;

/** The stored record keeps the contact's opening beside the signed document; this is the signed part. */
export function signedPetitionDocument<T extends { schema: string; contactOpening?: unknown }>(
  record: T,
): Omit<T, "contactOpening"> {
  const { contactOpening: _opening, ...document } = record;
  return document;
}

export function authorContactCommitment(contact: string, salt: string): Promise<Uint8Array> {
  return labelledHash(LABELS.authorContact, canonicalBytes({ contact, salt }));
}

/** `versionHash = H(L(petition) ‖ JCS(D))`: the form's document hash, over the signed part of the record. */
export function computeVersionHash(petitionDocument: unknown): Promise<Uint8Array> {
  // Only a plain object has an opening to leave out; any other value is hashed as itself, or refused.
  const plain =
    typeof petitionDocument === "object" &&
    petitionDocument !== null &&
    [Object.prototype, null].includes(Object.getPrototypeOf(petitionDocument));
  const record = petitionDocument as { schema: string; contactOpening?: unknown };
  return documentHash(LABELS.petition, plain ? signedPetitionDocument(record) : petitionDocument);
}

/** Hash of the undertaking text the author accepts. */
export function computeUndertakingHash(undertakingVersion: string, undertakingText: string): Promise<Uint8Array> {
  return labelledHash(LABELS.undertaking, undertakingVersion, undertakingText);
}

/** The three hashes a publication binds beside its version. */
interface PublishBinding {
  undertakingHash: Uint8Array;
  authorCiphertextHash: Uint8Array;
  authorStatementHash: Uint8Array;
}

/**
 * The publish challenge's inputs in their one order, for signing and for verifying alike: the label, the version,
 * then the undertaking, the author's ciphertext and the author's metadata.
 */
function publishChallengeInputs(
  versionHash: Uint8Array,
  binding: PublishBinding,
): [label: string, versionHash: Uint8Array, ...bound: Uint8Array[]] {
  return [
    LABELS.publish,
    versionHash,
    binding.undertakingHash,
    binding.authorCiphertextHash,
    binding.authorStatementHash,
  ];
}

/** The publish challenge: `H(L(publish) ‖ versionHash ‖ undertakingHash ‖ H(authorCiphertext) ‖ H(authorStatement))`. */
export function publishChallenge(
  versionHash: Uint8Array,
  undertakingHash: Uint8Array,
  authorCiphertextHash: Uint8Array,
  authorStatementHash: Uint8Array,
): Promise<Uint8Array> {
  return creatorChallenge(
    ...publishChallengeInputs(versionHash, { undertakingHash, authorCiphertextHash, authorStatementHash }),
  );
}

/** What a publication records beside its document: the author's signature, and the three hashes it binds (hex). */
export interface PublishEvidence<Signature> {
  undertakingHash: string;
  authorCiphertextHash: string;
  authorStatementHash: string;
  assertion: Signature;
}

/**
 * Key-substitution protection: the author signed this version's publish challenge, as `verify` checks it.
 * Petitions passes the author's passkey (`createRecordedPasskeyVerifier`); the challenge is the one `publishChallenge` gives.
 */
export async function verifyPublishEvidence<Signature>(
  versionHash: Uint8Array,
  evidence: PublishEvidence<Signature>,
  verify: CreatorVerifier<Signature>,
): Promise<boolean> {
  const hashes = [evidence.undertakingHash, evidence.authorCiphertextHash, evidence.authorStatementHash];
  if (!hashes.every((hash) => HEX_256.test(hash))) return false;
  return verifyCreator(
    verify,
    evidence.assertion,
    ...publishChallengeInputs(versionHash, {
      undertakingHash: fromHex(evidence.undertakingHash),
      authorCiphertextHash: fromHex(evidence.authorCiphertextHash),
      authorStatementHash: fromHex(evidence.authorStatementHash),
    }),
  );
}

/** `scope = H(L(scope-sign) ‖ petitionId)`; also the withdrawal scope. */
export function signingScope(petitionId: string): Promise<Uint8Array> {
  return answerScope(LABELS.scopeSign, petitionId);
}

/** The weekly allowance's scope for one device slot: `H(L(scope-allowance) ‖ epochId ‖ s)`. */
export function allowanceScope(epochId: string, slot: number): Promise<Uint8Array> {
  return labelledHash(LABELS.scopeAllowance, epochId, String(slot));
}

/** `H(blinded₁ ‖ … ‖ blindedₖ)`: every blinded ticket has the key's fixed length, so the joining is unambiguous. */
export function allowanceBatchHash(blinded: readonly Uint8Array[]): Promise<Uint8Array> {
  return sha256(concatBytes(...blinded));
}

/** `H(L(msg-allowance) ‖ epochId ‖ s ‖ batchHash)`: nobody on the way can swap the tickets. */
export function allowanceMessage(epochId: string, slot: number, batchHash: Uint8Array): Promise<Uint8Array> {
  return labelledHash(LABELS.messageAllowance, epochId, String(slot), batchHash);
}

/** `message = H(L(msg-sign) ‖ versionHash ‖ H(ciphertext) ‖ token)`. */
export function signingMessage(
  versionHash: Uint8Array,
  ciphertextHash: Uint8Array,
  token: Uint8Array,
): Promise<Uint8Array> {
  return answerMessage(LABELS.messageSign, versionHash, ciphertextHash, token);
}

/** `message = H(L(msg-withdraw) ‖ petitionId ‖ versionHash ‖ challenge)`. */
export function withdrawalMessage(
  petitionId: string,
  versionHash: Uint8Array,
  challenge: Uint8Array,
): Promise<Uint8Array> {
  return retractionMessage(LABELS.messageWithdraw, petitionId, versionHash, challenge);
}

/** The length of a guest signature's withdrawal secret `w`, in bytes. */
export const GUEST_SECRET_BYTES = 16;

/**
 * A guest signature's withdrawal tag: `H(L(guest-withdraw) ‖ petitionId ‖ w)`. Guests have no nullifier: the signer
 * seals this tag inside the record, and a notice carrying `w` withdraws the row whose record holds the same tag. Nobody
 * without `w`, the site included, can make that notice.
 */
export function guestWithdrawalTag(petitionId: string, secret: Uint8Array): Promise<Uint8Array> {
  return labelledHash(LABELS.guestWithdraw, petitionId, secret);
}

/**
 * A report's scope for one of an account's daily report slots: `H(L(scope-report) ‖ day ‖ n)`. Its tag
 * answers only "was slot n of this day used?", unrelated to signing or allowance tags.
 */
export function reportScope(day: string, slot: number): Promise<Uint8Array> {
  return labelledHash(LABELS.scopeReport, day, String(slot));
}

/** `H(L(msg-report) ‖ slug ‖ reason ‖ details ‖ challenge)`: nobody on the way can change the report. */
export function reportMessage(
  slug: string,
  reason: string,
  details: string,
  challenge: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(LABELS.messageReport, slug, reason, details, challenge);
}

/** `H(L(export) ‖ petitionId ‖ versionHash ‖ exportNo ‖ kind ‖ nonce)`: `kind` is the requested list type. */
export function exportChallenge(
  petitionId: string,
  versionHash: Uint8Array,
  exportNo: number,
  kind: string,
  nonce: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(LABELS.export, petitionId, versionHash, String(exportNo), kind, nonce);
}

/** Lifecycle transitions: the author signs the transition name and its canonical content. */
export function lifecycleChallenge(
  petitionId: string,
  transition: string,
  content: unknown,
  nonce: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(LABELS.lifecycle, petitionId, transition, canonicalBytes(content), nonce);
}

/** Optional author-reported delivery count. */
export function reviewedCountChallenge(
  petitionId: string,
  versionHash: Uint8Array,
  content: unknown,
  nonce: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(LABELS.reviewedCount, petitionId, versionHash, canonicalBytes(content), nonce);
}

/**
 * One moderation action on one or several petitions with one passkey prompt:
 * `H(L(moderation-batch) ‖ action ‖ JCS({ items, category, policyVersion, noteHash }) ‖ nonce)`, where `items` lists
 * each petition with the revision the administrator saw, in order.
 */
export function moderationBatchChallenge(
  action: string,
  content: {
    items: readonly { petitionId: string; expectedRevision: number }[];
    category: string | null;
    policyVersion: string;
    noteHash: string;
  },
  nonce: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(LABELS.moderationBatch, action, canonicalBytes(content), nonce);
}

/** A change to the site's limits: `H(L(limits) ‖ JCS({ values, expectedRevision }) ‖ nonce)`. */
export function limitsChallenge(
  content: { values: Readonly<Record<string, unknown>>; expectedRevision: number },
  nonce: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(LABELS.limits, canonicalBytes(content), nonce);
}

/** The start of a group renewal: `H(L(renewal) ‖ JCS({ family, overlapDays, closeAtSize }) ‖ nonce)`. */
export function renewalChallenge(
  content: { family: string; overlapDays: number; closeAtSize: number | null },
  nonce: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(LABELS.renewal, canonicalBytes(content), nonce);
}

/** The hash of a moderation note (of the empty string when there is none), as hex. */
export async function moderationNoteHash(note: string): Promise<string> {
  return toHex(await labelledHash(LABELS.moderationNote, utf8(note)));
}

export function loginChallenge(nonce: Uint8Array): Promise<Uint8Array> {
  return labelledHash(LABELS.login, nonce);
}

/** Identical-retry detection: `submission_hash = H(L(submission) ‖ JCS(submit))`. */
export function submissionHash(submitBody: unknown): Promise<Uint8Array> {
  return labelledHash(LABELS.submission, canonicalBytes(submitBody));
}

/** Reference code on lists and receipts: `H(ciphertext)` — random, never personal data. */
export function ciphertextHash(ciphertext: Uint8Array): Promise<Uint8Array> {
  return sha256(ciphertext);
}

/** Short printable form of a reference code: 20 hex digits in groups of four (80 bits). */
export function formatReferenceCode(hash: Uint8Array): string {
  return toHex(hash)
    .slice(0, 20)
    .replace(/(.{4})(?=.)/g, "$1 ");
}

/** Public hash chains (submissions log, transparency log): `H(L(log) ‖ previous ‖ entry)`. */
export function chainHash(logLabel: string, previousHash: Uint8Array, entry: Uint8Array): Promise<Uint8Array> {
  return labelledHash(logLabel, previousHash, entry);
}

export const GENESIS_HASH = new Uint8Array(32);

/** A transparency-log entry's chained body: the entry's own fields, and its kind's values under `data`. */
export interface ChainedTransparency {
  kind: string;
  petitionId: string | null;
  day: string;
  data: Record<string, unknown>;
}

/** A JSON object: not null, not an array. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The body a transparency-log payload chains, when it has the shape of one; its outer row is not consulted. */
export function parseTransparencyPayload(payload: string): ChainedTransparency | undefined {
  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isObject(body) || !isObject(body["data"])) return undefined;
  const { kind, petitionId, day } = body;
  if (typeof kind !== "string" || typeof day !== "string" || (petitionId !== null && typeof petitionId !== "string"))
    return undefined;
  return { kind, petitionId, day, data: body["data"] };
}

/** An entry as a log serves it: the chained payload, and the outer kind, petition and day (when given), not chained. */
type ServedTransparencyEntry = { kind: string; petitionId: string | null; day?: string; payload: string };

/** A transparency-log entry's chained body when it has the shape of one, and whether its outer row says the same. */
export function readTransparencyEntry(
  entry: ServedTransparencyEntry,
): { body: ChainedTransparency; outerMatches: boolean } | undefined {
  const body = parseTransparencyPayload(entry.payload);
  if (!body) return undefined;
  const sameDay = entry.day === undefined || body.day === entry.day;
  return { body, outerMatches: body.kind === entry.kind && body.petitionId === entry.petitionId && sameDay };
}

/**
 * A transparency-log entry's chained body, when its outer kind, petition and day (not chained) say exactly what the
 * body says; otherwise `undefined`. Every verifier reads entries through this, so none can be shown one kind of entry
 * as another.
 */
export function chainedTransparencyPayload(entry: ServedTransparencyEntry): ChainedTransparency | undefined {
  const read = readTransparencyEntry(entry);
  return read?.outerMatches ? read.body : undefined;
}
