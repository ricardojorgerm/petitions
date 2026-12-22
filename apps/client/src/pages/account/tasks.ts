// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Task navigation on the account page: deep links and browser Back, without fetching signature history. */
import { byId, isPlainClick, show } from "../../lib/site/dom.ts";
import { unlocked } from "./context.ts";

const TASKS: Record<string, readonly string[]> = {
  activity: ["signatures", "petitions"],
  details: ["saved", "perfil"],
  security: ["passkeys", "recovery", "delete"],
  admin: [],
};
/** The tasks the administrator account does not open on or list: it has no petitions or signatures. */
export const ordinaryTasks = ["activity", "details"];
/** The task shown without a hash. The administrator account holds no petitions or signatures: administration is its first task. */
export const navigation = { defaultTask: "activity" };
export function renderActiveAccountTask(focusTaskHeading = false): void {
  // "#admin/<tab>" belongs to the administration task; its module picks the tab.
  const requested = (location.hash.slice(1) || navigation.defaultTask).split("/")[0]!;
  if (requested === "recover-account") byId<HTMLDetailsElement>("recover-account").open = true;
  const task =
    Object.keys(TASKS).find((name) => name === requested || TASKS[name]!.includes(requested)) ?? navigation.defaultTask;
  for (const name of Object.keys(TASKS)) show(byId(name), name === task);
  for (const link of document.querySelectorAll<HTMLAnchorElement>(".account-menu a")) {
    if (link.hash === `#${task}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const nested = requested !== task && TASKS[task]!.includes(requested);
  if (unlocked && (nested || focusTaskHeading)) {
    const target = byId(nested ? requested : task);
    const heading = target.querySelector<HTMLElement>("h2, h3");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      // A deep link to a part scrolls to it; switching tabs keeps the menu where it is.
      if (nested) target.scrollIntoView({ block: "start" });
    }
  }
}

/**
 * Menu links switch tasks in place: the browser's own jump to the fragment would scroll the page past the menu.
 * The history entry and the hashchange event stay, so Back and the administration module work as before.
 */
export function switchTasksInPlace(menu: HTMLElement): void {
  menu.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[href^='#']");
    if (!link || !isPlainClick(event)) return;
    event.preventDefault();
    if (link.hash === location.hash) return;
    history.pushState(null, "", link.hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}
