// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Version 3 wire schemas. Field names and encodings belong to the archive. */
import { toBase64Url } from "@petitions/crypto";
import { isIdentityCommitment } from "@petitions/crypto/semaphore-identity";
import { z } from "zod";
import type { ArchiveKind } from "./archive-format.ts";
import { isDay } from "./dates.ts";
import { bytesOf, canonicalBase64Url } from "./schemas.ts";
import { MODERATION_ACTIONS, MODERATION_ACTORS } from "./visibility.ts";
import { TRANSPARENCY_KINDS } from "./transparency.ts";

const text = z.string();
const bool = z.boolean();
const integer = z.number().int();
const nonnegative = integer.nonnegative();
const positive = integer.positive();
const day = text.refine(isDay, "expected YYYY-MM-DD");
const instant = text
  .refine(
    (value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
    "expected ISO instant",
  )
  .transform((value) => new Date(value));
const bytes = bytesOf(canonicalBase64Url);
const commitment = text.refine(isIdentityCommitment, "invalid identity commitment");
const petitionRef = { petitionId: text };
const epochRef = { epochId: text };
const accountRef = { accountId: text };
const groupRef = { groupId: text };
const slot = { slotNo: integer, slotMinutes: positive };
const transparency = {
  kind: z.enum(TRANSPARENCY_KINDS),
  petitionId: text.nullable(),
  payload: text,
  day,
};
// The checker verifies the chain but skips the payload of an unknown entry kind.
const chainedTransparency = { ...transparency, kind: text };
const chain = { seq: positive, entryHash: bytes };
const epochKey = z.strictObject({ publicKeySpki: bytes, privateKeySealed: bytes.nullable() });
const signatureLog = { ...petitionRef, ciphertextHash: bytes, day };
const protocol = z.strictObject({
  anonymityFloor: positive,
  slotMinutes: positive,
  ticketsPerDevicePerWeek: positive,
  ticketSlotsPerAccount: positive,
});
const limitValues = z
  .strictObject({
    accountsPerDay: nonnegative.nullable(),
    publicationsPerDay: nonnegative.nullable(),
    admissionsPerDay: nonnegative,
    admissionsPerDomainPerDay: nonnegative,
    exemptDomains: z.array(text),
    emailAdmissionsPerAddressPerWeek: nonnegative,
    emailsPerAddressPerWeek: nonnegative,
    guestSignatures: bool,
    guestTicketsPerDay: nonnegative,
    guestTicketsPerAddressPerWeek: nonnegative,
    requestsPerIpPerMinute: nonnegative,
    maxOutstandingChallenges: nonnegative,
    timeZone: text,
    nextProtocol: protocol,
  })
  .partial();
const erased = z.strictObject({
  currentVersionHash: bytes,
  authorAccountId: text,
  petitionPublicKey: bytes,
  eligibleGroup: text,
  guestSignatures: bool,
  locale: text,
  adhesionDays: nonnegative,
  reopenAllowed: bool,
});

const schemas = {
  retiredLog: z.strictObject({ generation: positive, ...chain, ...chainedTransparency }),
  log: z.strictObject({ ...chain, ...chainedTransparency }),
  queuedLog: z.strictObject({ id: text, ...slot, ...transparency }),
  account: z.strictObject({ id: text, userHandle: bytes, createdDay: day }),
  credential: z.strictObject({
    ...accountRef,
    id: text,
    publicKey: bytes,
    counter: nonnegative,
    counterAssertion: bytes.optional(),
    transports: z.array(text),
    prfCapable: bool,
    createdDay: day,
  }),
  keyring: z.strictObject({
    ...accountRef,
    encryptedKeyring: bytes,
    passkeyWraps: z.record(text, text),
    recovery: z.strictObject({ wrap: text, publicKey: bytes }),
    writePublicKey: bytes,
    updatedDay: day,
    revision: positive,
  }),
  profile: z.strictObject({
    ...accountRef,
    handle: text,
    displayName: text,
    bio: text,
    website: text,
    contact: text.optional(),
    contactRelay: bool,
    memberSince: day,
  }),
  blob: z.strictObject({
    ...accountRef,
    kind: z.enum(["vault", "draft"]),
    blobId: text,
    data: bytes,
    revision: positive,
    updatedDay: day,
  }),
  administrator: z.strictObject({
    ...accountRef,
    setupPending: bool,
    setupExpiresAt: instant.nullable(),
  }),
  deletedAccount: z.strictObject({ accountMac: bytes }),
  group: z.strictObject({
    ...groupRef,
    family: text,
    generation: positive,
    openedAt: instant,
    overlapUntil: instant.nullable(),
    closeAtSize: positive.nullable(),
    closedAt: instant.nullable(),
    startedBy: text.nullable(),
    evidence: text.nullable(),
  }),
  groupChange: z.strictObject({
    ...groupRef,
    batchNo: positive,
    added: z.array(commitment).min(1),
    root: text,
    size: positive,
    ...slot,
    logged: bool,
  }),
  pendingCommitment: z.strictObject({ ...groupRef, commitment }),
  ticketEpoch: z.strictObject({
    ...epochRef,
    issueFrom: instant,
    issueUntil: instant,
    redeemUntil: instant,
    destroyed: bool,
    keys: z.strictObject({ ticket: epochKey, admission: epochKey, guest: epochKey, "guest-withdrawal": epochKey }),
    protocol: protocol.extend({ ticketKeyBits: positive }),
  }),
  spentTicket: z.strictObject({ ...epochRef, ticketHash: bytes }),
  spentAdmission: z.strictObject({ ...epochRef, tokenHash: bytes }),
  spentAllowance: z.strictObject({ ...epochRef, tagHash: bytes, batchHash: bytes }),
  petition: z.strictObject({
    id: text,
    slug: text,
    state: z.enum(["draft", "open", "closed", "adhesion", "archived", "purged"]),
    publishedOn: day.nullable(),
    closesOn: day,
    extended: bool,
    closedOn: day.nullable(),
    deliveredOn: day.nullable(),
    admittedOn: day.nullable(),
    adhesionEndsOn: day.nullable(),
    archivedOn: day.nullable(),
    purgedOn: day.nullable(),
    removedOn: day.nullable(),
    goals: z.strictObject({ milestones: z.array(positive) }),
    privateKeyWraps: z.array(z.strictObject({ wrapId: text, wrapped: text })),
    reviewedCount: z.strictObject({ count: nonnegative, day }).nullable(),
    version: z.strictObject({ document: text.nullable(), publishEvidence: text, day }),
    erased: erased.optional(),
  }),
  petitionChange: z.strictObject({ ...petitionRef, seq: positive, day, kind: text, content: text, evidence: text }),
  removal: z.strictObject({ ...petitionRef, removalId: text, day }),
  moderationAction: z.strictObject({
    id: text,
    petitionId: text,
    action: z.enum(MODERATION_ACTIONS),
    category: text.nullable(),
    policyVersion: text,
    note: text,
    actor: z.enum(MODERATION_ACTORS),
    credentialId: text.nullable(),
    evidence: text,
    revision: nonnegative,
    day,
    nonceHash: bytes.nullable(),
    requestHash: bytes.nullable(),
  }),
  limitChange: z.strictObject({
    id: text,
    values: limitValues,
    revision: nonnegative,
    credentialId: text,
    evidence: text,
    day,
    nonceHash: bytes.nullable(),
    requestHash: bytes.nullable(),
  }),
  limits: z.strictObject({ values: limitValues, revision: nonnegative }),
  report: z.strictObject({
    id: text,
    petitionId: text.nullable(),
    reason: text,
    details: text,
    day,
    fromAuthor: bool,
    status: z.enum(["open", "review", "closed"]),
    closedOn: day.nullable(),
    actionId: text.nullable(),
  }),
  submission: z.strictObject({
    ...petitionRef,
    id: text,
    versionHash: bytes,
    ciphertext: bytes.nullable(),
    sealedStatement: bytes.nullable(),
    submissionHash: bytes,
    exportNo: positive.nullable(),
    receivedDay: day,
  }),
  withdrawalNotice: z.strictObject({
    ...petitionRef,
    id: text,
    sealedStatement: bytes.nullable(),
    exportNo: positive.nullable(),
    receivedDay: day,
    ...slot,
  }),
  retrieval: z.strictObject({
    ...petitionRef,
    exportNo: positive,
    kind: z.enum(["full", "supplementary"]),
    submissionCount: nonnegative,
    noticeCount: nonnegative,
    comparisonCount: nonnegative,
    authorAssertion: text,
    resumeTokenHash: bytes.nullable(),
    resumeExpires: instant.nullable(),
    day,
  }),
  signatureLog: z.strictObject({ ...chain, ...signatureLog }),
  queuedSignatureLog: z.strictObject({ ...signatureLog, ...slot }),
} satisfies Record<ArchiveKind, z.ZodType>;

export type ArchiveRecords = { [K in ArchiveKind]: z.output<(typeof schemas)[K]> };

/** A record with its kind, which says its type: switching on `kind` narrows `record`. */
export type ArchiveEntry<K extends ArchiveKind = ArchiveKind> = { [P in K]: { kind: P; record: ArchiveRecords[P] } }[K];

/** Encode core and plugin records using the common JSON representation. */
export function encodeRecord(value: unknown): unknown {
  if (value instanceof Uint8Array) return toBase64Url(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(encodeRecord);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .map(([key, field]) => [key, encodeRecord(field)]),
    );
  return value;
}

export function decodeRecord<K extends ArchiveKind>(kind: K, value: unknown): ArchiveRecords[K] {
  return schemas[kind].parse(value) as ArchiveRecords[K];
}

/** `value` decoded as a record of `kind`, with its kind. */
export const decodeEntry = <K extends ArchiveKind>(kind: K, value: unknown) =>
  ({ kind, record: decodeRecord(kind, value) }) as ArchiveEntry<K>;
