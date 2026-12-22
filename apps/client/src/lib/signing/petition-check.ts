// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Key-substitution protection: before sealing anything, the signing page fetches D and the publish evidence and checks,
 * in the browser, that versionHash = H(L(petition) ‖ JCS(D)), that the author's passkey signed this D and key, and that
 * the publication is in the chained log. Independently supplied version links and independent monitors detect
 * replacement: the device keeps no record of the petitions it checked.
 */
import { computeVersionHash, fromBase64Url, verifyPublishEvidence, toHex } from "@petitions/crypto";
import type { PetitionDocument } from "@petitions/core";
import { get } from "../site/api.ts";
import { petitionPath } from "../site/dom.ts";
import { publishFields, verifiedLogContaining } from "../site/transparency.ts";
import { verifyEvidenceInWorker } from "../site/signing-worker-client.ts";

/**
 * The version a withdrawal proves against, without the document: a hidden petition's text is
 * not served, but its publication stays in the log. Undefined while the publication awaits its slot.
 */
export async function withdrawalVersion(petitionId: string): Promise<string | undefined> {
  const entry = (await verifiedLogContaining(petitionId))?.publishes[petitionId];
  return entry && entry !== "conflict" ? (JSON.parse(entry) as { versionHash: string }).versionHash : undefined;
}

export interface VerifiedPetition {
  petitionId: string;
  document: PetitionDocument;
  versionHash: Uint8Array;
  petitionPublicKey: Uint8Array;
}

export interface DocumentResponse {
  petitionId: string;
  document: string;
  versionHash: string;
  publishEvidence: {
    assertion: {
      authenticatorData: string;
      clientDataJSON: string;
      signature: string;
    };
    undertakingHash: string;
    authorCiphertextHash: string;
    authorStatementHash: string;
  };
}

/**
 * Everything checks out except that the publication is not in the public log, as seen through a cached copy of the log
 * in front of the site or a log that has not caught up (the server logs a publication in the same step as publishing).
 * Callers that only need a yes or no treat it as not verified.
 */
export class PublicationNotLogged extends Error {}

export async function verifyPublishedPetition(slug: string): Promise<VerifiedPetition | undefined> {
  return verifyPetitionDocument(await get<DocumentResponse>(petitionPath(slug, "/documento.json"), true));
}

/**
 * The same publication check for authenticated author responses, including hidden petitions. `undefined` when the
 * document, its hash or the author's signature fails; throws `PublicationNotLogged` when only the log entry is missing.
 */
export async function verifyPetitionDocument(response: DocumentResponse): Promise<VerifiedPetition | undefined> {
  // Nothing here depends on the address the site is served from: the author's assertion records the origin it was made
  // on and is checked against that, so moving the site to another domain does not change whether a publication verifies.
  const document = JSON.parse(response.document) as PetitionDocument;
  const versionHash = await computeVersionHash(document);
  if (toHex(versionHash) !== response.versionHash || document.petitionId !== response.petitionId) return undefined;
  // A content-addressed signing link supplied by the author names the one version this visit accepts.
  const expected = typeof location === "undefined" ? null : new URLSearchParams(location.hash.slice(1)).get("v");
  if (expected !== null && expected !== response.versionHash) return undefined;
  // The account id derives from the account's first passkey, so an author who published from an
  // added device has a different key here; the signature check below is what binds D to the author.
  const credentialPublicKey = fromBase64Url(document.author.credentialPublicKey);
  const evidence = response.publishEvidence;
  if (evidence.undertakingHash !== document.undertaking.textHash) return undefined;
  // The author's passkey is the creator's verifier, checked in the signing worker.
  const valid = await verifyPublishEvidence(versionHash, evidence, (challenge, assertion) =>
    verifyEvidenceInWorker(assertion, { challenge, coseCredentialPublicKey: credentialPublicKey }),
  );
  if (!valid) return undefined;
  // A log that does not verify, or contradicts what this device read before, fails like a bad signature:
  // waiting would not help. Only a verified log that lacks the publication means "not logged yet".
  const log = await verifiedLogContaining(response.petitionId);
  if (!log) return undefined;
  // Present with other fields, or twice: a contradiction.
  const logged = log.publishes[response.petitionId];
  if (logged === undefined) throw new PublicationNotLogged("publication not in the log yet");
  if (
    logged !==
    publishFields({
      versionHash: response.versionHash,
      credentialPublicKey: document.author.credentialPublicKey,
      undertakingHash: evidence.undertakingHash,
      authorCiphertextHash: evidence.authorCiphertextHash,
      authorStatementHash: evidence.authorStatementHash,
    })
  )
    return undefined;
  return {
    petitionId: response.petitionId,
    document,
    versionHash,
    petitionPublicKey: fromBase64Url(document.petitionPublicKey),
  };
}
