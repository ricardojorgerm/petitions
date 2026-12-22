// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What every step of the signing page shares: the page's data, the flow's state, moving between steps, and the end. */
import { errorMessage } from "../../lib/site/api.ts";
import { byId, hide, show, status, setStatusText, focusSection } from "../../lib/site/dom.ts";
import { readPageData } from "../../lib/site/page.ts";
import type { VerifiedPetition } from "../../lib/signing/petition-check.ts";
import { renderSigningProgress, receivedPresentation, type SigningPhase } from "@petitions/rendering";
import { renderCompletionSharing, celebrate } from "../../lib/sharing/sharing.ts";
import { showAuthorThanks } from "../../lib/signing/thanks.ts";
import type { UnlockedAccount } from "../../lib/account/index.ts";
import type { SealedRecord } from "../../protocol/record.ts";

import type { SignPageData } from "@petitions/rendering";

export const { data, t } = readPageData<SignPageData>();

interface State {
  verified?: VerifiedPetition;
  sealed?: SealedRecord;
  /** The form's details as read when Continue was pressed: what is sealed, and what "save my details" keeps. */
  record?: Record<string, unknown>;
  /** The account, once a passkey prompt in this page (create or get) opened it; not a cached unlock. */
  unlocked?: UnlockedAccount;
  /** The new account's recovery code, shown once the signature is done or waiting for its email. */
  recoveryCode?: string;
  /**
   * An earlier signature on this petition is still waiting for its email link (said on the final screen). Set once
   * an earlier attempt that was never sent is found and left in place, or none can exist (an account made in
   * this flow): this flow does not check for it again.
   */
  hasEarlierEmailAttempt?: boolean;
  /** The tab was already signed in when the page opened (the form was filled from it, no prompt yet). */
  signedInTab?: boolean;
  /** A guest may sign here: the signed document accepts it, as well as the page. Set once it is verified. */
  allowsGuestSignatures: boolean;
}
export const state: State = { allowsGuestSignatures: false };

/** Shows a step's section; a guest's email step is the third section, second in the progress. */
export function goToStep(step: 1 | 2 | 3, section = step): void {
  renderSigningProgress(t, step, state.allowsGuestSignatures);
  for (const index of [1, 2, 3] as const) show(byId(`step-${index}`), index === section);
  focusSection(byId(`step-${section}-title`), byId("signing-header"));
}

export function fail(error: unknown, region?: string): void {
  status(errorMessage(error, t), "error", region);
}

/** Another signature of the account on this petition was sent or received first. */
export const settledElsewhere = (): void => status(t.t("sign.settledElsewhere"), "warn");

export function finish(
  message: string,
  next: string,
  links: (Node | string)[] = [],
  phase: SigningPhase = "notice",
): void {
  renderSigningProgress(t, phase, state.allowsGuestSignatures);
  hide(byId("author-thanks"));
  hide(byId("completion-share"));
  hide(byId("step-1"));
  hide(byId("step-3"));
  hide(byId("step-2"));
  hide(byId("proof-progress"));
  status("");
  setStatusText(byId("done-message"), message);
  byId("done-next").replaceChildren(next, ...links);
  show(byId("done"));
  // Received: the earlier link will now say so. Still waiting: whichever is completed first counts.
  byId("also-waiting").textContent = t.t(phase === "received" ? "sign.earlierReplaced" : "sign.alsoWaiting");
  show(byId("also-waiting"), state.hasEarlierEmailAttempt === true);
  if (state.recoveryCode) {
    byId("recovery-code").textContent = state.recoveryCode;
    show(byId("recovery-no-prf"), state.unlocked?.prfWrapped === false);
    show(byId("recovery-box"));
  }
  byId("done-message").classList.toggle("ok", phase === "received");
  focusSection(byId("done-message"), byId("signing-header"));
  if (phase === "received" && state.verified) {
    receivedPresentation(t, state.allowsGuestSignatures);
    const document = state.verified.document;
    const text = document.translations[data.textLocale] ?? document;
    celebrate(byId("done-message"), message);
    showAuthorThanks(document, data.textLocale, t);
    renderCompletionSharing(t, text.title, `${data.origin}/${data.slug}`);
  }
}
