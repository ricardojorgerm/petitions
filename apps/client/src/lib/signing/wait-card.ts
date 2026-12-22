// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The card after an email request (`waitCard`): when the link is due, and where to look. */
import type { Translator } from "@petitions/core";
import { byId, show } from "../site/dom.ts";

/** Shows the card with the wait that applies: the longer, more private window when that was chosen. */
export function showWaitCard(t: Translator, morePrivate: boolean): void {
  byId("wait-eta").textContent = t.t(morePrivate ? "sign.email.waitPrivate" : "sign.email.wait");
  show(byId("waiting"));
  byId("waiting-title").focus();
}
