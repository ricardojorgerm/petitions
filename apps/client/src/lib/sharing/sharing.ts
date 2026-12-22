// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The sharing controls' own actions; each section's tools load only when it opens. */
import type { Translator } from "@petitions/core/i18n";
import { byId, element, hide, shareOrElse, show, status } from "../site/dom.ts";
import { loadPageScript } from "../site/page-script.ts";

type Words = Pick<Translator, "t">;
type TextField = HTMLInputElement | HTMLTextAreaElement;

/** Shows `field` with its text selected, to be copied by hand, and says so in the status line `statusId`. */
export function copyByHand(field: TextField, t: Words, statusId = "status"): void {
  if (field.parentElement) show(field.parentElement);
  field.select();
  status(t.t("share.copyManual"), "info", statusId);
}

/** Copies the text in `field`, saying so in the status line `statusId`; by hand where the browser refuses. */
export async function copyField(field: TextField, t: Words, statusId = "status"): Promise<void> {
  try {
    await navigator.clipboard.writeText(field.value);
    status(t.t("share.copied"), "ok", statusId);
  } catch {
    copyByHand(field, t, statusId);
  }
}

/** Loads the section's tools when it opens, which switches its controls on; a failed load is said in it, with a retry. */
function loadToolsOnOpen(section: HTMLDetailsElement, t: Words): void {
  const tools = section.querySelector("fieldset")!;
  const retry = element("button", { type: "button", class: "secondary" }, t.t("sign.tryAgain"));
  const failure = element(
    "div",
    { class: "hidden", role: "alert" },
    element("p", { class: "notice error" }, t.t("share.assetError")),
    retry,
  );
  tools.before(failure);
  const load = () => {
    hide(failure);
    loadPageScript("share-tools-script").then(
      () => (tools.disabled = false),
      () => show(failure),
    );
  };
  section.addEventListener("toggle", () => {
    if (section.open && tools.disabled) load();
  });
  retry.addEventListener("click", () => {
    // The retry button is about to go: attention stays on its section.
    section.querySelector("summary")!.focus();
    load();
  });
}

export function bindSharing(t: Words): void {
  const input = document.getElementById("share-url") as HTMLInputElement | null;
  const container = input?.closest<HTMLElement>(".sharing-controls");
  if (!input || !container || container.dataset["bound"]) return;
  container.dataset["bound"] = "true";
  const invitation = (): ShareData => {
    const title = container.dataset["title"] ?? "";
    return { title, text: `${title}\n${t.t("share.petitionInvitation")}`, url: input.value };
  };
  const copy = byId("copy-share");
  const native = byId("share-native");
  copy.addEventListener("click", () => void copyField(input, t));
  // Called directly in the click, so the browser still counts it as the person's action.
  native.addEventListener("click", () => shareOrElse(invitation(), () => copyByHand(input, t)));
  show(native, typeof navigator.share === "function");
  // Without a share sheet the share button stays hidden, and copying takes its look.
  if (native.classList.contains("hidden")) copy.className = native.className;
  show(copy);
  // The support panel's button: the share sheet, else the link copied, said beside the button.
  const sidebar = document.getElementById("share-sidebar");
  if (sidebar) {
    show(sidebar);
    sidebar.addEventListener("click", () =>
      shareOrElse(invitation(), () => void copyField(input, t, "share-sidebar-status")),
    );
  }
  for (const section of container.querySelectorAll("details")) loadToolsOnOpen(section, t);
  // What needs this script stays out of a page without it.
  show(byId("share-words"));
  show(byId("share-flyer"));
}

/** The success screen's sharing for `url`, shown only after confirmed success. */
export function renderCompletionSharing(t: Translator, title: string, url: string): void {
  const section = document.getElementById("completion-share");
  if (!section) return;
  const template = section.querySelector("template");
  if (template) {
    // The waiting view's controls carry the same ids.
    document.querySelector(".sharing-controls")?.remove();
    template.replaceWith(template.content);
  }
  section.querySelector<HTMLElement>(".sharing-controls")!.dataset["title"] = title;
  byId<HTMLInputElement>("share-url").value = url;
  show(section);
  bindSharing(t);
}

export function celebrate(message: HTMLElement, text: string): void {
  message.replaceChildren(element("span", { "aria-hidden": "true", class: "completion-check" }), text);
}
