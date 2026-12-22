// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Presentation only: terminal states come from the existing signing result, never a new request. */
import type { Translator } from "@petitions/core/i18n";
export type SigningPhase = 1 | 2 | 3 | "received" | "pending" | "notice";

/** A step's label key: for a guest, who signs without an account, the second step is the email. */
export const progressLabelKey = (index: 1 | 2 | 3, guest: boolean) =>
  index === 2 && guest ? "sign.progress2.guest" : `sign.progress${index}`;

export function renderSigningProgress(t: Translator, phase: SigningPhase, guest = false): void {
  const flow = document.querySelector<HTMLElement>(".signing-flow");
  if (flow) flow.dataset["phase"] = String(phase);
  const steps = document.querySelector<HTMLOListElement>(".signing-flow .steps");
  if (steps) steps.hidden = phase === "notice";
  const title = document.getElementById("signing-title");
  // Once received, the heading steps back visually but stays in the outline for screen readers.
  if (title) title.classList.toggle("visually-hidden", phase === "received");
  for (const index of [1, 2, 3] as const) {
    const indicator = document.getElementById(`step-indicator-${index}`);
    if (!indicator) continue;
    const label =
      index === 3 && phase === "received"
        ? t.t("sign.progressDone")
        : index === 3 && phase === "pending"
          ? t.t("sign.progressPending")
          : t.t(progressLabelKey(index, guest));
    const done = phase === "received" || index < (typeof phase === "number" ? phase : 3);
    indicator.querySelector(".step-name")!.textContent = label;
    indicator.classList.toggle("done", done);
    indicator.removeAttribute("aria-current");
    indicator.setAttribute("aria-label", done ? `${label}: ${t.t("sign.stepComplete")}` : label);
    if (phase === index || (phase === "pending" && index === 3)) indicator.setAttribute("aria-current", "step");
  }
}

export function receivedPresentation(t: Translator, guest = false): void {
  renderSigningProgress(t, "received", guest);
  // The message stands in for the heading it hides, at the same level.
  const level = document.getElementById("signing-title")?.tagName.slice(1) ?? "1";
  const message = document.getElementById("done-message");
  message?.setAttribute("role", "heading");
  message?.setAttribute("aria-level", level);
}
