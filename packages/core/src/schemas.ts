// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What is written over HTTP into archived records: the shared field types, their limits, and `written`, the schema of
 * each such field by record kind. Each is a strict subtype of the archive's schema for its field, so whatever a route
 * accepts, PostgreSQL holds as sent and the archive exports and decodes.
 */
import { LAYERED_KEY_LIMITS, PASSKEY_LIMITS, fromBase64Url } from "@petitions/crypto";
import { z } from "zod";
import { isContact, LINE_BREAKERS, MODERATION_NOTE_MAX } from "./constants.ts";
import { MAX_GOAL, MAX_GOALS } from "./goals.ts";

export function isCanonicalBase64Url(value: string): boolean {
  try {
    fromBase64Url(value);
    return true;
  } catch {
    return false;
  }
}

/** Unpadded base64url in the one spelling `toBase64Url` writes: the decoder refuses every other text. */
export const canonicalBase64Url = z.string().refine(isCanonicalBase64Url, "expected canonical base64url");
/** The bytes a canonical base64url text holds. */
export const bytesOf = (text: z.ZodString) => text.transform((value) => fromBase64Url(value));

/** A base64url field of a request: at most 150,000 bytes. */
export const base64url = canonicalBase64Url.max(200_000);
export const bytes = bytesOf(base64url);
/** The length of the base64url text of `count` bytes. */
const base64urlLength = (count: number) => Math.ceil((count * 4) / 3);
/** The base64url text of at most `count` bytes. */
const base64urlOfBytes = (count: number) => canonicalBase64Url.max(base64urlLength(count));
/** A keyring write's signature with the account's write key. */
export const accountSignature = base64urlOfBytes(LAYERED_KEY_LIMITS.signatureBytes);
const accountPublicKey = base64urlOfBytes(LAYERED_KEY_LIMITS.publicKeyBytes);

/** A vault or draft blob: up to 256 KiB of ciphertext, above the general field limit. */
export const MAX_BLOB_BYTES = 256 * 1024;
export const REPORT_DETAILS_MAX = 2000;

/**
 * Ceilings on what one account or one petition keeps, each well above ordinary use; migration
 * 003_budgets_checks_caps.sql says the same of the rows.
 */
/** Blobs an account keeps of each kind: its vault's records, its drafts. */
export const MAX_BLOBS_PER_ACCOUNT = 100;
/** Passkeys an account holds, and so the wraps in its keyring (each wrap names one of them). */
export const MAX_CREDENTIALS_PER_ACCOUNT = 20;
/**
 * Changes of one kind a petition's public history takes in one site day (its goal changes, its reviewed
 * counts, its updates): each is a row there and an entry of the transparency log for good.
 */
export const MAX_CHANGES_PER_DAY = 50;

/** A passkey's id, in base64url. */
export const CREDENTIAL_FIELD_MAX = 1400;
/**
 * A passkey's COSE public key, in base64url: the longest key with its COSE map, at most 16 bytes more (migration
 * 003_budgets_checks_caps.sql says the same in bytes).
 */
export const CREDENTIAL_PUBLIC_KEY_MAX = base64urlLength(PASSKEY_LIMITS.publicKeyBytes + 16);
/**
 * A passkey assertion's authenticator data, client data or signature, in base64url: each is kept as evidence. The
 * longest an authenticator sends is an ML-DSA signature.
 */
export const ASSERTION_FIELD_MAX = base64urlLength(PASSKEY_LIMITS.signatureBytes);

/**
 * One line of text that PostgreSQL holds as sent: no control character or line break, and no half of a
 * surrogate pair, which it would keep as U+FFFD.
 */
export const singleLine = z.string().regex(new RegExp(`^[^${LINE_BREAKERS}]*$`, "u"));
/** Text of several lines: tabs and line breaks, and no other control character. */
export const multiLine = z.string().regex(/^(?:[\t\n\r]|[^\p{Cc}\p{Cs}])*$/u);

/** How to reach a person: a web address or an email address. */
export const contactSchema = singleLine.max(200).refine(isContact);

/** Goals data outside D: the author's goals (milestones), which they can change after publishing. */
export const goalsSchema = z.object({
  milestones: z.array(z.number().int().min(1).max(MAX_GOAL)).max(MAX_GOALS),
});
export type Goals = z.infer<typeof goalsSchema>;

/** A wrap of the master key, by a passkey or the recovery code. */
const wrap = base64url.max(400);

export const written = {
  keyring: {
    encryptedKeyring: base64url,
    /** Credential id → that passkey's wrap of the master key. */
    passkeyWraps: z
      .record(singleLine.max(CREDENTIAL_FIELD_MAX), wrap)
      .refine((wraps) => Object.keys(wraps).length <= MAX_CREDENTIALS_PER_ACCOUNT),
    /** A recovery code: its wrap of the master key and its public key, only ever set together. */
    recovery: z.object({ wrap, publicKey: accountPublicKey }),
    writePublicKey: accountPublicKey,
  },
  profile: {
    contact: singleLine.trim().pipe(contactSchema),
    handle: z.string().regex(/^[a-z0-9-]{3,40}$/),
    displayName: singleLine.trim().min(1).max(80),
    bio: multiLine.max(1000),
    website: singleLine.max(200).refine((value) => value === "" || /^https?:\/\//.test(value)),
    contactRelay: z.boolean(),
  },
  blob: { data: bytesOf(base64urlOfBytes(MAX_BLOB_BYTES)) },
  petition: {
    goals: goalsSchema,
    privateKeyWraps: z.array(z.object({ wrapId: singleLine.max(40), wrapped: singleLine.max(400) })).max(10),
    reviewedCount: z.object({ count: z.number().int().min(0) }),
  },
  report: { details: multiLine.max(REPORT_DETAILS_MAX) },
  moderationAction: { note: multiLine.max(MODERATION_NOTE_MAX) },
};
