// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Author retrieval: opening and drawing run in the render worker; this page handles the choices and the drawn
 * list.
 */
import { fromHex, reviewedCountChallenge } from "@petitions/crypto";
import { PageNotice } from "../lib/site/api.ts";
import { byId, withBusy, status } from "../lib/site/dom.ts";
import { runSignedAction, signedPost } from "../lib/account/signed-action.ts";
import { authorDetails, authorDetailsReady, data, state, t } from "./delivery/context.ts";
import { closeOpenedList, layOutDeliveryList, openList, showCancel, showFailure } from "./delivery/export.ts";

/** The details ticked for printing; throws with none, before anything is opened. */
function chosenFieldIds(): string[] {
  const fieldIds = [...document.querySelectorAll<HTMLInputElement>('input[name="export-field"]:checked')].map(
    (input) => input.value,
  );
  if (!fieldIds.length) throw new PageNotice(t.t("delivery.fields.required"));
  return fieldIds;
}

byId("export-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await withBusy(byId<HTMLFieldSetElement>("export-controls"), async () => {
    try {
      await authorDetailsReady;
      const fieldIds = chosenFieldIds();
      const opened = state.opened ?? (await openList());
      await layOutDeliveryList(opened, fieldIds);
    } catch (error) {
      showCancel(false);
      showFailure(error);
    }
  });
});

byId("close-list").addEventListener("click", closeOpenedList);

byId("publish-count").addEventListener("click", (event) => {
  const path = `/api/author/petitions/${data.petitionId}`;
  void runSignedAction(event.currentTarget as HTMLButtonElement, t, async () => {
    await authorDetailsReady;
    // The count of the last list drawn, without publishing anything else about it.
    const count = state.listCount!;
    if (!confirm(`${t.t("delivery.publishConfirm")}\n${count}`)) return;
    await signedPost(
      `${path}/reviewed-count`,
      { count },
      (nonce) => reviewedCountChallenge(data.petitionId, fromHex(authorDetails().versionHashHex), { count }, nonce),
      `${path}/lifecycle/nonce`,
    );
    status(t.t("manage.done"), "ok");
  });
});
