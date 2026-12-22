// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The petition document `D` (docs/protocol.md#1-labels-and-values), `versionHash = H(L(petition) ‖ JCS(D))`. D is
 * frozen at publish: one D per petition. Schedule and goals live outside D and change only through signed author
 * actions. The author's details are copied from their profile at publish, so signers keep a record of who asked.
 */
import { z } from "zod";
import {
  authorContactCommitment,
  canonicalize,
  fromBase64Url,
  HEX_256,
  isPublicKey,
  PETITION_DOCUMENT_SCHEMA,
  toHex,
  utf8,
  type RecordEnvelope,
} from "@petitions/crypto";

export { PETITION_DOCUMENT_SCHEMA };
import { REGION_ID } from "./constants.ts";
import { MAX_DOCUMENT_BYTES, MAX_SECTIONS, MAX_SIGNER_FIELDS } from "./field-model.ts";
import { fieldDefinitionSchema } from "./fields.ts";
import { isLanguageTag } from "./i18n.ts";
import {
  canonicalBase64Url,
  contactSchema,
  CREDENTIAL_FIELD_MAX,
  CREDENTIAL_PUBLIC_KEY_MAX,
  isCanonicalBase64Url,
  multiLine,
  singleLine,
} from "./schemas.ts";

const sectionSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  title: singleLine.trim().min(1).max(200),
  /** Small Markdown subset: paragraphs, emphasis, lists, links (see views/markdown.ts). */
  body: multiLine.max(20_000),
});

/** The document's text holds no control character but, where it runs over several lines, tabs and line breaks. */
const textSchema = z.object({
  thankYou: multiLine.trim().max(1000).optional(),
  title: singleLine.trim().min(5).max(200),
  summary: multiLine.trim().min(1).max(1_000),
  sections: z.array(sectionSchema).min(1).max(MAX_SECTIONS),
});

const publicAuthorSchema = z
  .object({
    name: singleLine.trim().min(1).max(80),
    description: multiLine.max(1000),
  })
  .strict();

const documentFields = z
  .object({
    reopenAllowed: z.boolean(),
    petitionId: z.uuid(),
    locale: singleLine.min(2).max(10),
    ...textSchema.shape,
    translations: z.record(singleLine.min(2).max(10), textSchema),
    recipient: z.object({
      name: singleLine.trim().min(2).max(300),
      suggestionId: singleLine.max(80).optional(),
    }),
    eligibleGroup: z.string().regex(/^(members|attested:[a-z0-9-]+)$/),
    /**
     * Present and true when the author accepts signatures confirmed by email without an account (guest
     * signatures); absent, only members sign.
     */
    guestSignatures: z.literal(true).optional(),
    signerFields: z.array(fieldDefinitionSchema).min(1).max(MAX_SIGNER_FIELDS),
    adhesionDays: z.number().int().min(0).max(365),
    /** The public key signers seal to: sealed-forms' own key check. */
    petitionPublicKey: z
      .string()
      .refine((key) => isCanonicalBase64Url(key) && isPublicKey(fromBase64Url(key)), "not a sealing key"),
    author: z.object({
      accountId: canonicalBase64Url.length(43),
      credentialId: canonicalBase64Url.min(16).max(CREDENTIAL_FIELD_MAX),
      /** COSE_Key of the author's passkey, base64url. */
      credentialPublicKey: canonicalBase64Url.min(40).max(CREDENTIAL_PUBLIC_KEY_MAX),
    }),
    undertaking: z.object({
      version: singleLine.min(1).max(40),
      textHash: z.string().regex(HEX_256),
    }),
    regionPack: z.object({
      id: z.string().regex(REGION_ID),
      version: singleLine.max(20),
    }),
  })
  .strict();

/**
 * The author's contact is signed as a commitment; its opening travels with the document to publication,
 * where the site checks it, and is kept outside the signed public document.
 */
export const petitionDocumentSchema = documentFields.extend({
  schema: z.literal(PETITION_DOCUMENT_SCHEMA),
  authorDetails: publicAuthorSchema.extend({ contactCommitment: z.string().regex(HEX_256) }),
  contactOpening: z
    // The salt is only ever hashed as text, so a document already published may hold any spelling of it.
    .object({ contact: contactSchema, salt: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
    .strict()
    .optional(),
});

export type PetitionDocument = z.infer<typeof petitionDocumentSchema>;

export async function validPetitionContact(document: PetitionDocument): Promise<boolean> {
  const opening = document.contactOpening;
  return (
    !!opening &&
    toHex(await authorContactCommitment(opening.contact, opening.salt)) === document.authorDetails.contactCommitment
  );
}

/** A document whose hash covers exactly what was signed: parsing must not have dropped or changed anything. */
export function parseSignedDocument(value: unknown): PetitionDocument | undefined {
  const document = parsePetitionDocument(value);
  return document && canonicalize(document) === canonicalize(value) ? document : undefined;
}

/** The language a document is shown in when `locale` is asked for: that translation, else the one it was written in. */
export const textLocaleFor = (document: PetitionDocument, locale: string): string =>
  document.translations[locale] ? locale : document.locale;

/** The document's text in `locale`, or in the language it was written in. */
export const documentText = (document: PetitionDocument, locale: string) =>
  document.translations[textLocaleFor(document, locale)] ?? document;

/** A stored version's document; none once the site erased its text, or while the public view withholds it. */
export const storedDocument = (version: { document: string | null } | undefined): PetitionDocument | undefined =>
  version?.document ? parsePetitionDocument(JSON.parse(version.document)) : undefined;

/** `value` as a petition document; `undefined` when its shape, its ids, its translations or its size are not valid. */
export function parsePetitionDocument(value: unknown): PetitionDocument | undefined {
  const parsed = petitionDocumentSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const ids = parsed.data.signerFields.map((field) => field.id);
  if (new Set(ids).size !== ids.length) return undefined;
  const sectionIds = parsed.data.sections.map((section) => section.id);
  if (new Set(sectionIds).size !== sectionIds.length) return undefined;
  if (utf8(JSON.stringify(parsed.data)).length > MAX_DOCUMENT_BYTES) return undefined;
  for (const [locale, text] of Object.entries(parsed.data.translations)) {
    if (
      locale === parsed.data.locale ||
      !isLanguageTag(locale) ||
      text.sections.length !== sectionIds.length ||
      text.sections.some((part, i) => part.id !== sectionIds[i])
    )
      return undefined;
  }
  return parsed.data;
}

export { isPetitionSlug, RESERVED_SLUGS, slugFromReference, SLUG_PATTERN } from "./slugs.ts";

/**
 * The signer record sealed to the petition key: the sealed form's envelope, `{ v: 1, versionHash, fields }`.
 * `versionHash` is inside every record. `fields` also holds the app's fields (`appField`).
 */
export type SignerRecord = RecordEnvelope;
