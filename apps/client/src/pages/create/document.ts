// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The petition document built from a draft, and the public page as readers will see it. */
import { fromBase64Url, toBase64Url, toHex } from "@petitions/crypto";
import { addDays } from "@petitions/core/dates";
import type { FieldDefinition } from "@petitions/core/field-model";
import { addressEnforced } from "@petitions/core/field-model";
import { parseGoals } from "@petitions/core/goals";
import { buildPetitionDocument, newPetitionKeyPair, type DraftText } from "../../protocol/author.ts";
import { petitionView } from "@petitions/rendering";
import { type Draft, data, t, session, editor } from "./context.ts";

export function signerFields(draftValues: Draft): FieldDefinition[] {
  return [
    ...data.catalog
      .filter((field) => draftValues.fieldIds.includes(field.id))
      .map((field) => {
        const area = field.area && (draftValues.area ?? field.area);
        const address = field.address && (draftValues.address ?? field.address);
        return {
          ...field,
          ...(area ? { area } : {}),
          ...(address ? { address } : {}),
          required:
            Boolean(area?.requiredAreaCode) ||
            Boolean(address && addressEnforced(address)) ||
            draftValues.requiredIds.includes(field.id),
        };
      }),
    ...draftValues.customFields
      .filter((field) => field.label)
      .map((field) => ({
        id: field.id,
        type: "text" as const,
        label: { [draftValues.locale]: field.label },
        required: field.required,
        validators: [],
        reviewRole: "none" as const,
        privacyClass: "other" as const,
        retention: "until-purge" as const,
      })),
  ];
}
export async function newDraft(): Promise<Draft> {
  const keys = await newPetitionKeyPair();
  return {
    petitionId: crypto.randomUUID(),
    privateKey: toBase64Url(keys.privateKey),
    publicKey: toBase64Url(keys.publicKey),
    title: "",
    summary: "",
    // One section to start, with a neutral title the author can change; more are optional.
    sections: [{ id: crypto.randomUUID(), title: t.t("create.section.defaultTitle"), body: "" }],
    recipient: "",
    closesOn: addDays(data.today, Math.min(60, data.maxOpenDays)),
    locale: data.locale,
    milestones: data.suggestedMilestones.join(", "),
    adhesionDays: 0,
    reopenAllowed: false,
    guestSignatures: data.guestSignatures,
    fieldIds: data.catalog.filter((field) => field.recommended).map((field) => field.id),
    requiredIds: data.catalog.filter((field) => field.recommended).map((field) => field.id),
    customFields: [],
    slug: "",
    translations: {},
  };
}
export async function buildDocument(draftValues: Draft) {
  const text: DraftText = {
    locale: draftValues.locale,
    title: draftValues.title,
    summary: draftValues.summary,
    thankYou: draftValues.thankYou ?? "",
    sections: draftValues.sections,
    translations: draftValues.translations ?? {},
    recipient: {
      name: draftValues.recipient,
      ...(data.recipients.find((r) => r.name === draftValues.recipient)
        ? { suggestionId: data.recipients.find((r) => r.name === draftValues.recipient)!.id }
        : {}),
    },
    signerFields: signerFields(draftValues),
    adhesionDays: 0,
    reopenAllowed: draftValues.reopenAllowed ?? false,
    // Signed only while the site takes guests; a draft saved while it took none takes the default.
    guestSignatures: data.guestSignatures && (draftValues.guestSignatures ?? true),
    authorDetails: {
      name: session.profile?.displayName ?? "",
      description: session.profile?.bio ?? "",
      contact: session.profile?.contact ?? "",
    },
  };
  // A recovery sign-in adds a passkey before it returns, so the editor always holds one.
  const passkey = session.unlocked!.unlockedWith;
  if (passkey.kind !== "passkey") throw new Error("the author's passkey is not known");
  return buildPetitionDocument({
    petitionId: draftValues.petitionId,
    draft: text,
    petitionPublicKey: fromBase64Url(draftValues.publicKey),
    author: {
      accountId: session.unlocked!.accountId,
      credentialId: passkey.credentialId,
      credentialPublicKey: fromBase64Url(passkey.credentialPublicKey ?? ""),
    },
    undertaking: data.undertaking,
    regionPack: data.region,
  });
}
export function milestones(draftValues: Draft): number[] {
  return parseGoals(draftValues.milestones);
}

/** The public page as readers will see it, for the review step and the full-page preview. */
export function previewMarkup(draftValues: Draft, built: Awaited<ReturnType<typeof buildDocument>>): string {
  // Until the author step names them, the preview shows a placeholder rather than the account's code.
  const named = built.document.authorDetails.name.trim()
    ? built.document
    : {
        ...built.document,
        authorDetails: { ...built.document.authorDetails, name: t.t("create.livePreview.author") },
      };
  return petitionView(t, {
    document: named,
    slug: draftValues.slug,
    versionHashHex: toHex(built.versionHash),
    state: "draft",
    publishedOn: null,
    closesOn: draftValues.closesOn,
    closedOn: null,
    deliveredOn: null,
    adhesionEndsOn: null,
    signable: false,
    counts: { received: 0, downloads: 0 },
    reviewed: null,
    milestones: milestones(draftValues),
    author: {
      displayName: session.profile?.displayName ?? t.t("create.livePreview.author"),
      handle: session.profile?.handle ?? null,
      accountId: session.unlocked!.accountId,
      ...(session.identity ? { identity: session.identity } : {}),
    },
    preview: true,
    textLocale: editor.previewLanguage,
  }).value;
}
