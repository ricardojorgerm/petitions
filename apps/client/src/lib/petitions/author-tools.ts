// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import type { Goals } from "@petitions/core";
import { parseGoals, validGoals } from "@petitions/core/goals";
/**
 * The petition page's author tools, loaded only on a device that wrote the petition. The page carries no session, so
 * they stay hidden until the session-checked author API answers for this petition; every change still needs a fresh
 * passkey assertion.
 */
import { lifecycleChallenge } from "@petitions/crypto";
import { get } from "../site/api.ts";
import { formatMessages } from "@petitions/core/i18n";
import { byId, replaceWithMarkup, show, status } from "../site/dom.ts";
import { reloadSoon, runSignedAction, signedPost } from "../account/signed-action.ts";
import { submitUpdateAction, wireUpdateForm } from "./updates.ts";
import { loadPageScript } from "../site/page-script.ts";
import { announceOwnProfile } from "../site/identity-extension.ts";
import { publicFetch } from "../../workers/site-fetch.ts";

export async function startAuthorTools(locale: string, petitionId: string): Promise<void> {
  const tools = document.getElementById("author-tools");
  if (!tools?.dataset["tools"]) return;
  const author = await get<{ goals: Goals; canUpdate: boolean; state: string }>(
    `/api/author/petitions/${petitionId}/author`,
  ).catch(() => undefined);
  if (!author || ["draft", "purged"].includes(author.state)) return;
  // Public markup, fetched only now so that other visitors never download it; no session goes with it.
  const fragment = await publicFetch(tools.dataset["tools"]!)
    .then((response) =>
      response.ok ? (response.json() as Promise<{ html: string; messages: Record<string, string> }>) : undefined,
    )
    .catch(() => undefined);
  if (!fragment) return;
  replaceWithMarkup(tools, fragment.html);
  const t = formatMessages(locale, fragment.messages);
  const say = (message: string, kind: "ok" | "error" | "info" = "info") => status(message, kind, "author-tools-status");
  const buttons = [...tools.querySelectorAll<HTMLButtonElement>("[data-author-tool]")];
  const open = (tool: string | null) => {
    for (const button of buttons) {
      const active = button.dataset["authorTool"] === tool;
      button.setAttribute("aria-expanded", String(active));
      show(byId(`author-tool-${button.dataset["authorTool"]}`), active);
    }
    if (tool) byId(`author-tool-${tool}`).querySelector<HTMLElement>("input,select,textarea")?.focus();
  };
  for (const button of buttons)
    button.addEventListener("click", () =>
      open(button.getAttribute("aria-expanded") === "true" ? null : button.dataset["authorTool"]!),
    );
  show(
    buttons.find((button) => button.dataset["authorTool"] === "update")!,
    author.canUpdate,
  );

  wireUpdateForm(
    () => say(t.t("updates.invalid"), "error"),
    (button, action) =>
      runSignedAction(
        button,
        t,
        async () => {
          await submitUpdateAction(petitionId, action);
          say(t.t("authorTools.updatePublished"), "ok");
          reloadSoon();
        },
        "author-tools-status",
      ),
  );

  const milestonesInput = byId<HTMLInputElement>("author-milestones");
  milestonesInput.value = author.goals.milestones.join(", ");
  byId("author-tool-goals").addEventListener("submit", (event) => {
    event.preventDefault();
    const milestones = parseGoals(milestonesInput.value);
    const valid = validGoals(milestones);
    milestonesInput.setCustomValidity(valid ? "" : t.t("create.goals.invalid"));
    milestonesInput.setAttribute("aria-invalid", String(!valid));
    if (!valid) {
      milestonesInput.reportValidity();
      return;
    }
    const goals = { milestones: [...milestones].sort((a, b) => a - b) };
    void runSignedAction(
      event.submitter as HTMLButtonElement,
      t,
      async () => {
        await signedPost(`/api/author/petitions/${petitionId}/goals`, { goals }, (nonce) =>
          lifecycleChallenge(petitionId, "goals", goals, nonce),
        );
        say(t.t("authorTools.saved"), "ok");
        reloadSoon();
      },
      "author-tools-status",
    );
  });
  tools.hidden = false;
  const handle = document.querySelector<HTMLElement>(".petition-author .author-identity")?.dataset["profileHandle"];
  if (handle) announceOwnProfile(handle);
  void loadPageScript("extensions-script");
}
