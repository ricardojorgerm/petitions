// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Publishing is the author's first signature: one passkey assertion over `H(L(publish) ‖ versionHash ‖ undertakingHash
 * ‖ H(authorCiphertext) ‖ H(authorStatement))` signs the text, recipient, fields and petition key, accepts the
 * data-protection undertaking and authorises the author's own record. One transaction writes the single version row,
 * the author's submission and the log entries, and D is then frozen. A request that signs the same hashes as a stored
 * publication is its retry and gets the stored petition back, before the transaction and under the intake lock alike.
 */
import {
  canonicalize,
  ciphertextHash,
  computeUndertakingHash,
  computeVersionHash,
  fromBase64Url,
  publishChallenge,
  isSealedRecord,
  sha256,
  submissionHash,
  toBase64Url,
  toHex,
  bytesEqual,
} from "@petitions/crypto";
import type { Day } from "../../dates.ts";
import {
  addressSelectionsValid,
  areaSelectionsValid,
  fieldConfigurationIsSupported,
  isCatalogField,
} from "../../fields.ts";
import { applyTransition, type LifecycleFacts } from "../../lifecycle.ts";
import { NO_MODERATION } from "../../visibility.ts";
import { lifecyclePolicy, today, type CoreContext } from "../../context.ts";
import {
  parseSignedDocument,
  validPetitionContact,
  RESERVED_SLUGS,
  SLUG_PATTERN,
  type PetitionDocument,
} from "../../petition-document.ts";
import type { Goals } from "../../schemas.ts";
import { err, ok, type Result } from "../../result.ts";
import type { StorageOperations } from "../../ports.ts";
import { parsePublishEvidence } from "../../rows.ts";
import type { PetitionRow, PetitionVersionRow, PrivateKeyWrap, PublishEvidence } from "../../rows.ts";
import type { TransparencyPayloads } from "../../transparency.ts";
import { capReached, lockedLimits } from "../site/limits.ts";
import { queueSubmissionsLogEntry, appendPublicationNow } from "../site/logs.ts";
import { MEMBERS_GROUP } from "../../constants.ts";
import { signerStands } from "../administration/signed-action.ts";

/** The petition fields committed to by the signed document. */
export async function petitionProjection(document: PetitionDocument) {
  return {
    id: document.petitionId,
    currentVersionHash: await computeVersionHash(document),
    authorAccountId: document.author.accountId,
    petitionPublicKey: fromBase64Url(document.petitionPublicKey),
    eligibleGroup: document.eligibleGroup,
    guestSignatures: document.guestSignatures === true,
    locale: document.locale,
    title: document.title,
    summary: document.summary,
    recipient: document.recipient.name,
    adhesionDays: document.adhesionDays,
    reopenAllowed: document.reopenAllowed,
  };
}

export interface PublishRequest {
  /** The signed-in account publishing it: the passkey that signs must be this account's. */
  accountId: string;
  document: unknown;
  authorCiphertext: Uint8Array;
  authorStatement: Uint8Array;
  assertion: unknown;
  slug: string;
  closesOn: Day;
  goals: Goals;
  privateKeyWraps: PrivateKeyWrap[];
}

export type PublishError =
  | "document-invalid"
  | "fields-unknown"
  | "custom-fields-not-allowed"
  | "group-unavailable"
  | "region-mismatch"
  | "undertaking-mismatch"
  | "ciphertext-size"
  | "assertion-invalid"
  | "author-mismatch"
  | "administrator-cannot-author"
  | "recovery-missing"
  | "key-wrap-missing"
  | "slug-invalid"
  | "slug-taken"
  | "dates-invalid"
  | "already-published-differently"
  /** The document accepts guest signatures while the administrator has them switched off. */
  | "guest-disabled"
  /** The administrator's publication cap for today is reached. */
  | "publications-full";

/**
 * The publish entry: the author's signature over the petition's version, the key that made it and the hashes it
 * binds, from the evidence publication stores. Only these fields are announced.
 */
export function publicationEntry(
  versionHash: Uint8Array,
  credentialPublicKey: string,
  { assertion, undertakingHash, authorCiphertextHash, authorStatementHash }: PublishEvidence,
): TransparencyPayloads["publish"] {
  const { authenticatorData, clientDataJSON, signature, credentialId } = assertion;
  return {
    versionHash: toHex(versionHash),
    credentialPublicKey,
    undertakingHash,
    authorCiphertextHash,
    authorStatementHash,
    assertion: { authenticatorData, clientDataJSON, signature, credentialId },
  };
}

interface Published {
  petitionId: string;
  slug: string;
  versionHash: Uint8Array;
}

/**
 * What a publish request signs, short of the undertaking hash, which D fixes: the version hash of D and the
 * hashes of the author's record and of its sealed statement.
 */
interface PublicationHashes {
  versionHash: Uint8Array;
  authorCiphertextHash: Uint8Array;
  authorStatementHash: Uint8Array;
}

/**
 * Publication equality: the stored publication is this one when it signed the same hashes. Nothing else takes
 * part: a fresh assertion over the same challenge is the same publication, and the slug, closing day,
 * goals and key wraps, which the assertion does not sign, are answered with the stored petition's own.
 */
function samePublication(version: PetitionVersionRow, hashes: PublicationHashes): boolean {
  const evidence = parsePublishEvidence(version);
  return (
    bytesEqual(version.versionHash, hashes.versionHash) &&
    evidence.authorCiphertextHash === toHex(hashes.authorCiphertextHash) &&
    evidence.authorStatementHash === toHex(hashes.authorStatementHash)
  );
}

/**
 * The answer to a publish request whose petition id is already taken, or undefined when it is free. A retry of
 * the same publication returns the existing petition, without a second author submission; anything else is
 * refused.
 */
async function findExistingPublication(
  store: StorageOperations,
  petitionId: string,
  hashes: PublicationHashes,
): Promise<Result<Published, PublishError> | undefined> {
  const existing = await store.getPetition(petitionId);
  if (!existing) return undefined;
  const version = await store.getPetitionVersion(petitionId);
  if (version && samePublication(version, hashes)) {
    return ok({ petitionId: existing.id, slug: existing.slug, versionHash: version.versionHash });
  }
  return err("already-published-differently");
}

async function checkDocument(context: CoreContext, raw: unknown): Promise<Result<PetitionDocument, PublishError>> {
  // The hash covers exactly what the browser sent.
  const document = parseSignedDocument(raw);
  if (!document || !(await validPetitionContact(document))) return err("document-invalid");
  if (document.regionPack.id !== context.regionPack.id || document.regionPack.version !== context.regionPack.version) {
    return err("region-mismatch");
  }
  if (document.eligibleGroup !== MEMBERS_GROUP) return err("group-unavailable");
  if (
    !fieldConfigurationIsSupported(document.signerFields, context.registry) ||
    !areaSelectionsValid(document.signerFields, context.registry) ||
    !addressSelectionsValid(document.signerFields, context.registry)
  )
    return err("fields-unknown");
  if (
    !context.config.fields.allowCustom &&
    !document.signerFields.every((field) => isCatalogField(field, context.registry))
  ) {
    return err("custom-fields-not-allowed");
  }
  return ok(document);
}

export async function publishPetition(
  context: CoreContext,
  request: PublishRequest,
): Promise<Result<Published, PublishError>> {
  const checked = await checkDocument(context, request.document);
  if (!checked.ok) return checked;
  const document = checked.value;

  const undertakingText = context.regionPack.undertakingText(document.undertaking.version);
  if (document.undertaking.version !== context.config.undertakingVersion || undertakingText === undefined) {
    return err("undertaking-mismatch");
  }
  const undertakingHash = await computeUndertakingHash(document.undertaking.version, undertakingText);
  if (toHex(undertakingHash) !== document.undertaking.textHash) return err("undertaking-mismatch");

  for (const blob of [request.authorCiphertext, request.authorStatement]) {
    if (!isSealedRecord(blob, context.config.submission.maxCiphertextBytes)) return err("ciphertext-size");
  }

  const projection = await petitionProjection(document);
  const versionHash = projection.currentVersionHash;
  const authorCiphertextHash = await ciphertextHash(request.authorCiphertext);
  const authorStatementHash = await sha256(request.authorStatement);
  const challenge = await publishChallenge(versionHash, undertakingHash, authorCiphertextHash, authorStatementHash);
  const verified = await context.assertions.verifyAssertion(request.assertion, challenge);
  if (!verified.ok) return err("assertion-invalid");
  const author = verified.value;
  if (
    author.accountId !== request.accountId ||
    author.accountId !== document.author.accountId ||
    author.credentialId !== document.author.credentialId ||
    toBase64Url(author.credentialPublicKey) !== document.author.credentialPublicKey
  ) {
    return err("author-mismatch");
  }
  // The administrator account's keys were made by the server; it never holds petitions.
  if ((await context.storage.getAdministrator())?.accountId === author.accountId)
    return err("administrator-cannot-author");

  const hashes = { versionHash, authorCiphertextHash, authorStatementHash };
  const earlier = await findExistingPublication(context.storage, document.petitionId, hashes);
  if (earlier) return earlier;

  // An author needs a way back into the account: every keyring is made with its recovery code.
  if (!(await context.storage.getKeyring(author.accountId))) return err("recovery-missing");
  // The daily cap and the guest switch are decided under the lock only, after the retry check there: an identical
  // request that took the day's last place meanwhile makes this one its retry, not a refusal.
  if (!request.privateKeyWraps.some((wrap) => wrap.wrapId === "amk")) return err("key-wrap-missing");
  if (!SLUG_PATTERN.test(request.slug)) return err("slug-invalid");
  // A site path reads to the author like any other address already in use.
  if (RESERVED_SLUGS.has(request.slug)) return err("slug-taken");

  const day = today(context);
  // The new row's facts, as a draft before its publish transition.
  const draftFacts: LifecycleFacts = {
    state: "draft",
    publishedOn: null,
    closesOn: request.closesOn,
    extended: false,
    closedOn: null,
    deliveredOn: null,
    admittedOn: null,
    adhesionEndsOn: null,
    archivedOn: null,
    purgedOn: null,
    adhesionDays: projection.adhesionDays,
    reopenAllowed: projection.reopenAllowed,
  };
  const transition = applyTransition(draftFacts, { kind: "publish" }, day, lifecyclePolicy(context.config));
  // The publish transition checks the closing day: a real day, after today, within the longest opening.
  if (!transition.ok) return err("dates-invalid");

  const row: PetitionRow = {
    ...transition.value.facts,
    ...projection,
    slug: request.slug,
    goals: request.goals,
    privateKeyWraps: request.privateKeyWraps,
    reviewedCount: null,
    moderation: NO_MODERATION,
  };
  const evidence: PublishEvidence = {
    assertion: author.evidence,
    undertakingHash: toHex(undertakingHash),
    authorCiphertextHash: toHex(authorCiphertextHash),
    authorStatementHash: toHex(authorStatementHash),
  };

  return context.storage.transaction(async (transaction) => {
    await transaction.lockAnonymousIntake();
    // Asked again under the lock, before any limit, the guest switch or the slug can refuse it.
    const concurrent = await findExistingPublication(transaction, document.petitionId, hashes);
    if (concurrent) return concurrent;
    if (!(await signerStands(transaction, author, "author"))) return err("assertion-invalid" as const);
    const locked = (await lockedLimits(context, transaction)).values;
    if (document.guestSignatures && !locked.guestSignatures) return err("guest-disabled" as const);
    if (capReached(locked.publicationsPerDay, await transaction.countPublicationsOn(day)))
      return err("publications-full" as const);
    if (await transaction.slugExists(request.slug)) return err("slug-taken" as const);
    await transaction.insertPetition(row);
    await transaction.insertPetitionVersion({
      petitionId: row.id,
      versionHash,
      document: canonicalize(document),
      publishEvidence: JSON.stringify(evidence),
      day,
    });
    await transaction.insertSubmission({
      id: context.random.uuid(),
      petitionId: row.id,
      versionHash,
      ciphertext: request.authorCiphertext,
      sealedStatement: request.authorStatement,
      submissionHash: await submissionHash({
        petitionId: row.id,
        source: "author",
        ciphertext: toBase64Url(request.authorCiphertext),
      }),
      exportNo: null,
      receivedDay: day,
    });
    await queueSubmissionsLogEntry(context, transaction, row.id, authorCiphertextHash);
    await transaction.insertPetitionChange({
      petitionId: row.id,
      day,
      kind: "publish",
      content: canonicalize({
        closesOn: row.closesOn,
        goals: row.goals,
      }),
      evidence: JSON.stringify(author.evidence),
    });
    // Intentional public authorship is an atomic exception to the anonymous publication clock, with or
    // without split storage: the author can check the logged publication at once.
    await appendPublicationNow(
      context,
      transaction,
      row.id,
      publicationEntry(versionHash, document.author.credentialPublicKey, evidence),
    );
    return ok({ petitionId: row.id, slug: row.slug, versionHash });
  });
}
