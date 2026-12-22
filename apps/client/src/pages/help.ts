// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { isPlainClick } from "../lib/site/dom.ts";
import { startStepper } from "../lib/site/stepper.ts";

/** Consume the editor handoff once, then keep the private destination on this help visit's history entry. */
const link = document.getElementById("return-to-create") as HTMLAnchorElement | null;
const handoffKey = "petitions-editor-help-next";
try {
  const pending = sessionStorage.getItem(handoffKey);
  sessionStorage.removeItem(handoffKey);
  const saved = pending ?? history.state?.editorReturn;
  if (link && saved) {
    const target = new URL(saved, location.origin);
    if (target.origin === location.origin && target.pathname === "/criar") {
      const destination = target.pathname + target.search;
      history.replaceState({ ...history.state, editorReturn: destination }, "");
      link.href = destination;
      document.getElementById("return-to-create-line")?.classList.remove("hidden");
      document.querySelector(".tabs")?.addEventListener("click", (event) => {
        if (
          event instanceof MouseEvent &&
          !event.defaultPrevented &&
          isPlainClick(event) &&
          event.target instanceof Element &&
          event.target.closest("a[href]")
        ) {
          try {
            sessionStorage.setItem(handoffKey, destination);
          } catch {
            /* optional navigation enhancement */
          }
        }
      });
    }
  }
} catch {
  /* Without storage there is nothing to return to; the menu still links to Create. */
}

/** Answers start closed; a link to one opens it. */
const openLinkedTopic = () => {
  let id: string;
  try {
    id = decodeURIComponent(location.hash.slice(1));
  } catch {
    return;
  }
  const target = document.getElementById(id);
  if (target instanceof HTMLDetailsElement && !target.open) {
    target.open = true;
    requestAnimationFrame(() => target.scrollIntoView({ block: "start" }));
  }
};
openLinkedTopic();
addEventListener("hashchange", openLinkedTopic);

/** The steps on how a signature works read one at a time. */
const steps = document.getElementById("simply-steps");
if (steps) startStepper(steps);
export {};
