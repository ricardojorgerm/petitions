// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Every passkey prompt is visible on the page while it is open: a small panel says the site is waiting and offers
 * Cancel. A cancelled, timed-out or impossible prompt becomes a plain-language `PasskeyProblem` that pages show as an alert.
 */
import { browserSupportsWebAuthn, WebAuthnAbortService } from "@simplewebauthn/browser";
import { markPasskeyProblem } from "./passkey-help.ts";
import { loadedPageData } from "../site/page.ts";
import { PageNotice } from "../site/api.ts";
import { clearStatusProblem } from "../site/dom.ts";

export class PasskeyProblem extends PageNotice {
  constructor(message: string) {
    super(message);
    markPasskeyProblem(message);
  }
}

interface PasskeyMessages {
  pending: string;
  cancel: string;
  cancelled: string;
  unavailable: string;
}

const FALLBACK: PasskeyMessages = {
  pending: "Waiting for your passkey…",
  cancel: "Cancel",
  cancelled: "The passkey request was cancelled or took too long. Try again.",
  unavailable: "This browser cannot use passkeys here. Try another browser or device.",
};

/** The page's own translations, read when a prompt opens; a bundle that read no page data shows the English ones. */
function readPasskeyMessages(): PasskeyMessages {
  const catalog = loadedPageData()?.messages ?? {};
  return {
    pending: catalog["auth.pending"] ?? FALLBACK.pending,
    cancel: catalog["auth.cancel"] ?? FALLBACK.cancel,
    cancelled: catalog["auth.cancelled"] ?? FALLBACK.cancelled,
    unavailable: catalog["auth.unavailable"] ?? FALLBACK.unavailable,
  };
}

function showPendingPasskeyPanel(text: PasskeyMessages): HTMLElement {
  const box = document.createElement("div");
  box.className = "passkey-pending";
  box.setAttribute("role", "status");
  const label = document.createElement("span");
  label.textContent = text.pending;
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "secondary";
  cancel.textContent = text.cancel;
  cancel.addEventListener("click", () => WebAuthnAbortService.cancelCeremony());
  box.append(label, cancel);
  // Next to the page's own status line when it has one, so it never covers the content; else at the foot.
  const status = document.getElementById("status");
  if (status) {
    box.classList.add("in-flow");
    status.after(box);
  } else document.body.append(box);
  return box;
}

/**
 * Runs one passkey prompt behind a panel that says the site is waiting. Throws a `PasskeyProblem` when passkeys are
 * unavailable or the prompt is cancelled or times out; any other error passes through.
 */
export async function ceremony<T>(run: () => Promise<T>): Promise<T> {
  const text = readPasskeyMessages();
  if (!browserSupportsWebAuthn()) throw new PasskeyProblem(text.unavailable);
  clearStatusProblem();
  const box = showPendingPasskeyPanel(text);
  try {
    const result = await run();
    clearStatusProblem();
    return result;
  } catch (error) {
    const { name, code } = (error !== null && typeof error === "object" ? error : {}) as {
      name?: string;
      code?: string;
    };
    if (name === "NotAllowedError" || name === "AbortError" || code === "ERROR_CEREMONY_ABORTED")
      throw new PasskeyProblem(text.cancelled);
    if (name === "SecurityError" || name === "NotSupportedError") throw new PasskeyProblem(text.unavailable);
    throw error;
  } finally {
    box.remove();
  }
}
