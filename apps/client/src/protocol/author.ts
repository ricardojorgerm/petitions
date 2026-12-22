// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Author-side publish steps, all in the author's browser: building D and sealing the author's own record and statement.
 */
import {
  authorContactCommitment,
  PETITION_DOCUMENT_SCHEMA,
  computeUndertakingHash,
  computeVersionHash,
  randomBytes,
  toBase64Url,
  toHex,
} from "@petitions/crypto";
import { generateKeyPair } from "@petitions/crypto/open";
import type { FieldDefinition, PetitionDocument } from "@petitions/core";
import { MEMBERS_GROUP } from "@petitions/core/constants";
import { sealStatement } from "@petitions/core/statement";
import { sealSignerRecord } from "./record.ts";

export interface DraftText {
  authorDetails: { name: string; description: string; contact: string };
  reopenAllowed: boolean;
  thankYou?: string;
  locale: string;
  title: string;
  summary: string;
  sections: { id: string; title: string; body: string }[];
  translations?: PetitionDocument["translations"];
  recipient: { name: string; suggestionId?: string };
  signerFields: FieldDefinition[];
  adhesionDays: number;
  /** Accept signatures confirmed by email without an account. Signed into the document only when true. */
  guestSignatures?: boolean;
}

export interface AuthorIdentity {
  accountId: string;
  credentialId: string;
  credentialPublicKey: Uint8Array;
}

export const newPetitionKeyPair = generateKeyPair;

export async function buildPetitionDocument(input: {
  petitionId: string;
  draft: DraftText;
  petitionPublicKey: Uint8Array;
  author: AuthorIdentity;
  undertaking: { version: string; text: string };
  regionPack: { id: string; version: string };
}): Promise<{
  document: Extract<PetitionDocument, { schema: typeof PETITION_DOCUMENT_SCHEMA }>;
  versionHash: Uint8Array;
  undertakingHash: Uint8Array;
}> {
  const undertakingHash = await computeUndertakingHash(input.undertaking.version, input.undertaking.text);
  const recipient =
    input.draft.recipient.suggestionId === undefined
      ? { name: input.draft.recipient.name }
      : {
          name: input.draft.recipient.name,
          suggestionId: input.draft.recipient.suggestionId,
        };
  const { contact, ...authorDetails } = input.draft.authorDetails;
  const salt = toBase64Url(randomBytes(32));
  const document: Extract<PetitionDocument, { schema: typeof PETITION_DOCUMENT_SCHEMA }> = {
    schema: PETITION_DOCUMENT_SCHEMA,
    authorDetails: { ...authorDetails, contactCommitment: toHex(await authorContactCommitment(contact, salt)) },
    contactOpening: { contact, salt },
    reopenAllowed: input.draft.reopenAllowed,
    petitionId: input.petitionId,
    locale: input.draft.locale,
    title: input.draft.title,
    summary: input.draft.summary,
    ...(input.draft.thankYou !== undefined ? { thankYou: input.draft.thankYou } : {}),
    sections: input.draft.sections,
    translations: input.draft.translations ?? {},
    recipient,
    eligibleGroup: MEMBERS_GROUP,
    ...(input.draft.guestSignatures ? { guestSignatures: true as const } : {}),
    signerFields: input.draft.signerFields,
    adhesionDays: input.draft.adhesionDays,
    petitionPublicKey: toBase64Url(input.petitionPublicKey),
    author: {
      accountId: input.author.accountId,
      credentialId: input.author.credentialId,
      credentialPublicKey: toBase64Url(input.author.credentialPublicKey),
    },
    undertaking: {
      version: input.undertaking.version,
      textHash: toHex(undertakingHash),
    },
    regionPack: input.regionPack,
  };
  return {
    document,
    versionHash: await computeVersionHash(document),
    undertakingHash,
  };
}

/**
 * The author's record and `authorStatement`, the author's own signature statement `{ nullifier, H(authorCiphertext) }`.
 */
export async function sealAuthorRecord(input: {
  versionHash: Uint8Array;
  petitionPublicKey: Uint8Array;
  /**
   * The author's nullifier for this petition, computeNullifier(authorIdentitySecret, signingScope(petitionId)), from
   * the prover worker; never the admitted signing identity.
   */
  nullifier: string;
  fields: Record<string, unknown>;
}): Promise<{
  authorCiphertext: Uint8Array;
  authorStatement: Uint8Array;
  authorCiphertextHash: Uint8Array;
}> {
  const sealed = await sealSignerRecord(input.petitionPublicKey, input.versionHash, input.fields, "author");
  const authorStatement = await sealStatement(input.petitionPublicKey, input.versionHash, {
    kind: "signature",
    signer: "author",
    data: { ciphertextHash: toHex(sealed.ciphertextHash), proof: { kind: "publication", nullifier: input.nullifier } },
  });
  return {
    authorCiphertext: sealed.ciphertext,
    authorStatement,
    authorCiphertextHash: sealed.ciphertextHash,
  };
}
