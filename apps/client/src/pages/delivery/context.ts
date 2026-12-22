// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What the delivery page's parts share: the page's data, the state of the list that is open, and the
 * author's details, loaded once from the author API and checked against the published document.
 */
import { toHex } from "@petitions/crypto";
import type { PetitionDocument, SharedListStatus } from "@petitions/core";
import { cachedUnlocked, unlockFromSnapshot, type KeyringSnapshot } from "../../lib/account/index.ts";
import { getAssertion } from "../../lib/account/webauthn.ts";
import {
  PublicationNotLogged,
  verifyPetitionDocument,
  type DocumentResponse,
} from "../../lib/signing/petition-check.ts";
import { ApiError, errorMessage, get } from "../../lib/site/api.ts";
import { byId, element, status } from "../../lib/site/dom.ts";
import { readPageData } from "../../lib/site/page.ts";
import { fieldLabelText } from "@petitions/rendering";

import type { DeliveryData } from "@petitions/rendering";

/** The author-only part of the page, from the author API: the session cookie never comes with a page. */
export interface AuthorDetails {
  document: PetitionDocument;
  publishEvidence: DocumentResponse["publishEvidence"];
  versionHashHex: string;
  privateKeyWraps: { wrapId: string; wrapped: string }[];
  /** The petition's live link, if it has one. */
  sharedList: SharedListStatus | null;
}

export const { data, t } = readPageData<DeliveryData>();
/** The list open in the renderer until the author closes it, with its pages' mark, and the last list's count. */
export const state: {
  opened: { exportNo: number; exportId: string; pattern: Uint8Array } | undefined;
  /** Signatures in the last list drawn, the count the author may publish. */
  listCount: number | undefined;
} = {
  opened: undefined,
  listCount: undefined,
};
let loadedDetails: AuthorDetails | undefined;
/** The author's details; throws until `authorDetailsReady` has resolved. */
export function authorDetails(): AuthorDetails {
  if (!loadedDetails) throw new Error("author details have not loaded");
  return loadedDetails;
}
export const authorDetailsReady: Promise<void> = get<AuthorDetails>(
  `/api/author/petitions/${data.petitionId}/author`,
).then(async (loaded) => {
  // Still without the publication, the public log's lag is said in its own words.
  const checked = await verifyPetitionDocument({
    petitionId: data.petitionId,
    document: JSON.stringify(loaded.document),
    versionHash: loaded.versionHashHex,
    publishEvidence: loaded.publishEvidence,
  }).catch((error: unknown) =>
    Promise.reject(
      error instanceof PublicationNotLogged ? new ApiError("", t.t("account.petitions.notLoggedYet"), 0) : error,
    ),
  );
  if (!checked || checked.petitionId !== data.petitionId) throw new Error("publication integrity check failed");
  loadedDetails = { ...loaded, document: checked.document, versionHashHex: toHex(checked.versionHash) };
  byId("export-field-choices").replaceChildren(
    ...checked.document.signerFields.map((field) =>
      element(
        "label",
        { class: "check" },
        element("input", { type: "checkbox", name: "export-field", value: field.id, checked: "" }),
        fieldLabelText(t, field),
      ),
    ),
  );
  // A petition that is not public has no title on the page until the author's own request returns it.
  const heading = document.querySelector("h1");
  if (heading) heading.textContent = t.t("delivery.title", { title: loaded.document.title });
});
authorDetailsReady.catch((error: unknown) => status(errorMessage(error, t), "error"));

/** One passkey prompt answering `challenge`, which also opens the account unless this tab holds it open. */
export async function passkeyUnlocking(challenge: Uint8Array) {
  const cached = await cachedUnlocked();
  status(t.t("auth.waiting"));
  const assertion = await getAssertion(challenge, data.rpId, [], { prf: !cached });
  try {
    const unlocked =
      cached ??
      (await unlockFromSnapshot(
        await get<KeyringSnapshot>(`/api/account/keyring/${encodeURIComponent(assertion.response.id)}`),
        assertion.prfOutput,
      ));
    return { assertion, unlocked };
  } finally {
    // The PRF output opens the master key: used here or not at all, it is not kept.
    assertion.prfOutput?.fill(0);
  }
}
