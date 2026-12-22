// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Lifecycle management for authors: extend once, close now, record delivery. Each change is one bound get(). */
import { lifecycleChallenge } from "@petitions/crypto";
import { ApiError, errorMessage, get } from "../lib/site/api.ts";
import type { UpdateAction, PublicUpdate } from "@petitions/core/petition-updates";
import { submitUpdateAction, updateCard, wireUpdateForm } from "../lib/petitions/updates.ts";
import { byId, element, show, status } from "../lib/site/dom.ts";
import { readPageData, type BasePageData } from "../lib/site/page.ts";
import { reloadSoon, runSignedAction, signedPost } from "../lib/account/signed-action.ts";

const { data, t } = readPageData<BasePageData & { petitionId: string }>();
type Transition =
  | { kind: "extend"; closesOn: string }
  | { kind: "reopen"; closesOn: string }
  | { kind: "close" }
  | { kind: "recordDelivery"; deliveredOn: string; admittedOn: string | null };

function applyLifecycleTransition(button: HTMLButtonElement, transition: Transition): void {
  void runSignedAction(button, t, async () => {
    await signedPost(`/api/author/petitions/${data.petitionId}/lifecycle`, { transition }, (nonce) =>
      lifecycleChallenge(data.petitionId, transition.kind, transition, nonce),
    );
    status(t.t("manage.done"), "ok");
    reloadSoon();
  });
}

const valueOf = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
/** A lifecycle form: its button stays busy while its change is signed and sent. */
function onLifecycleSubmit(formId: string, transition: () => Transition): void {
  document.getElementById(formId)?.addEventListener("submit", (event) => {
    event.preventDefault();
    applyLifecycleTransition(event.submitter as HTMLButtonElement, transition());
  });
}

onLifecycleSubmit("extend-form", () => ({ kind: "extend", closesOn: valueOf("new-closes-on") }));
document
  .getElementById("close-now")
  ?.addEventListener("click", (event) =>
    applyLifecycleTransition(event.currentTarget as HTMLButtonElement, { kind: "close" }),
  );
onLifecycleSubmit("reopen-form", () => ({ kind: "reopen", closesOn: valueOf("reopen-closes-on") }));

function sendUpdate(button: HTMLButtonElement, action: UpdateAction): Promise<boolean | undefined> {
  return runSignedAction(button, t, async () => {
    await submitUpdateAction(data.petitionId, action);
    // Saved, whatever the list shows: the site does not merge a repeat, so a resubmit would publish it twice.
    await loadUpdates().catch(() => undefined);
    status(t.t("updates.saved"), "ok");
  });
}
async function loadUpdates(): Promise<void> {
  const tools = document.getElementById("update-tools");
  const result = await get<{ document: { title: string } | null; updates: PublicUpdate[]; canUpdate: boolean }>(
    `/api/author/petitions/${data.petitionId}/author`,
  );
  const heading = document.querySelector("h1");
  if (heading && result.document) heading.textContent = t.t("manage.title", { title: result.document.title });
  if (!tools) return;
  show(tools);
  show(byId("update-form"), result.canUpdate);
  const list = byId("author-updates");
  list.replaceChildren(
    ...result.updates.map((update) =>
      updateCard(
        t,
        update,
        [
          element("h3", {}, update.title),
          element("p", { class: "small muted" }, `${t.day(update.day)} · ${t.t("updates.authorReported")}`),
        ],
        (remove) => void sendUpdate(remove, { kind: "remove-update", seq: update.seq }),
      ),
    ),
  );
}
wireUpdateForm(() => status(t.t("updates.invalid"), "error"), sendUpdate);
void loadUpdates().catch((error: unknown) =>
  // Signed out is a normal first visit, not a failure: say how to go on, calmly.
  error instanceof ApiError && (error.status === 401 || error.code.startsWith("session"))
    ? status(t.t("manage.signIn"), "info")
    : status(errorMessage(error, t), "error"),
);

onLifecycleSubmit("delivery-form", () => ({
  kind: "recordDelivery",
  deliveredOn: valueOf("delivered-on"),
  admittedOn: valueOf("admitted-on") || null,
}));
