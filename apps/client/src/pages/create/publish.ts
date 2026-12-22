// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Publishing: the author's signed record, held in the draft until the site confirms it, and an exact retry. */
import { ensureAuthorIdentity } from "../../lib/petitions/author-identity.ts";
import {
  ciphertextHash,
  computeVersionHash,
  computeUndertakingHash,
  fromBase64Url,
  publishChallenge,
  sha256,
  signingScope,
  toBase64Url,
  wrapPetitionKey,
} from "@petitions/crypto";
import { ApiError, del, get, PageNotice, post } from "../../lib/site/api.ts";
import { byId, petitionPath, status } from "../../lib/site/dom.ts";
import { nullifierFor } from "../../lib/membership/prover.ts";
import { updateKeyring } from "../../lib/account/index.ts";
import { getAssertion } from "../../lib/account/webauthn.ts";
import { checkRecord, readRecord } from "../../lib/signing/record-form.ts";
import { sealAuthorRecord } from "../../protocol/author.ts";
import { addAuthored } from "../../lib/account/authored.ts";
import { data, t, session, editor } from "./context.ts";
import { checkSlug, recheckSlug } from "./slug.ts";
import { signerFields, buildDocument, milestones } from "./document.ts";
import { collectDraftFromForm, persistForPublish } from "./draft-form.ts";
import { setEditorLocked } from "./apply-draft.ts";
import { validateThroughStep, goToEditorStep } from "./steps.ts";

export async function publish(): Promise<void> {
  if (!editor.draft || !session.unlocked) return;
  if (!validateThroughStep(4)) throw new PageNotice(t.t("create.validation"));
  // Said beside the Publish button, with focus on what is missing, never only at the top of a long page.
  const draftValues = collectDraftFromForm();
  const fields = signerFields(draftValues);
  const blocking = checkRecord(fields, t, "author");
  const record = readRecord(fields, "author");
  const undertaking = byId<HTMLInputElement>("undertaking");
  if (blocking.length || !undertaking.checked) {
    status(blocking.length ? t.t(blocking[0]!.errorKey) : t.t("create.undertaking.missing"), "error", "publish-status");
    (blocking.length ? document.getElementById(`author-${blocking[0]!.fieldId}`) : undertaking)?.focus();
    return;
  }
  status("", "info", "publish-status");
  if (!editor.draft.pending && !(await checkSlug(true))) {
    await goToEditorStep(2, false);
    return;
  }
  if (!editor.draft.pending && !session.profile) {
    await goToEditorStep(4, false);
    status(t.t("create.profile.needed"), "error");
    return;
  }
  if (!editor.draft.pending) {
    const built = await buildDocument(draftValues);
    if (!session.unlocked.keyring.authorIdentitySecret)
      await updateKeyring(session.unlocked, (keyring) => {
        ensureAuthorIdentity(keyring);
        return keyring;
      });
    const nullifier = await nullifierFor(
      fromBase64Url(session.unlocked.keyring.authorIdentitySecret!),
      await signingScope(draftValues.petitionId),
    );
    const sealed = await sealAuthorRecord({
      versionHash: built.versionHash,
      petitionPublicKey: fromBase64Url(draftValues.publicKey),
      nullifier,
      fields: record,
    });
    const wrapped = await wrapPetitionKey(
      session.unlocked.amk,
      draftValues.petitionId,
      fromBase64Url(draftValues.privateKey),
    );
    editor.draft.pending = {
      document: built.document,
      authorCiphertext: toBase64Url(sealed.authorCiphertext),
      authorStatement: toBase64Url(sealed.authorStatement),
      slug: draftValues.slug,
      closesOn: draftValues.closesOn,
      goals: { milestones: milestones(draftValues) },
      privateKeyWraps: [{ wrapId: "amk", wrapped: toBase64Url(wrapped) }],
    };
    await persistForPublish();
    setEditorLocked(true);
  }
  const pending = editor.draft.pending!;
  const expected = await computeVersionHash(pending.document);
  try {
    const existing = await get<{ versionHash: string; slug: string }>(
      `/api/author/petitions/${editor.draft.petitionId}/author`,
    );
    // Published from another tab with another text: the public petition opens, and this draft stays.
    if (existing.versionHash !== toBase64Url(expected)) return location.assign(petitionPath(existing.slug));
    return await afterPublished(existing.slug);
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "petition-not-found")) throw e;
  }

  await updateKeyring(session.unlocked, (keyring) => {
    keyring.petitionKeys[editor.draft!.petitionId] = editor.draft!.privateKey;
    return keyring;
  });
  const versionHash = expected,
    undertakingHash = await computeUndertakingHash(
      pending.document.undertaking.version,
      data.undertakings?.[pending.document.undertaking.version] ?? data.undertaking.text,
    );
  // Exact ciphertext and document are retained across retries, including a lost success response.
  const challenge = await publishChallenge(
    versionHash,
    undertakingHash,
    await ciphertextHash(fromBase64Url(pending.authorCiphertext)),
    await sha256(fromBase64Url(pending.authorStatement)),
  );
  if (!pending.sent) {
    const result = await post<{ available: boolean }>("/api/slugs/check", { slug: pending.slug }, true);
    if (!result.available) {
      delete editor.draft.pending;
      setEditorLocked(false);
      await recheckSlug();
      await goToEditorStep(2, false);
      await persistForPublish();
      return;
    }
  }
  status(t.t("auth.waiting"));
  const assertion = await getAssertion(challenge, data.rpId, [pending.document.author.credentialId]);
  pending.sent = true;
  await persistForPublish();
  const result = await post<{ slug: string }>("/api/author/petitions", { ...pending, assertion: assertion.response });
  await afterPublished(result.slug);
}

/**
 * The petition is public (published now, or by an earlier attempt whose answer was lost): its draft goes from
 * this browser and the account, this device remembers it as its own, and the page opens it.
 */
async function afterPublished(slug: string): Promise<void> {
  const petitionId = editor.draft!.petitionId;
  await editor.store!.remove(petitionId);
  await del(`/api/account/blobs/draft/${petitionId}`).catch(() => undefined);
  editor.localSaved = true;
  addAuthored(petitionId);
  location.assign(`/${slug}`);
}
