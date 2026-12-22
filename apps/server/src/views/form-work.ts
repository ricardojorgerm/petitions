// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { html, type SafeHtml } from "@petitions/rendering";
import type { Translator } from "@petitions/core";

/**
 * A plain POST form's proof of work (security/form-work.ts): its challenge, the counter the page's script
 * finds (pages/form-work.ts), which then enables the form's buttons, written `disabled`.
 */
export const formWorkFields = (t: Translator, challenge: string): SafeHtml =>
  html`<input type="hidden" name="work" value="${challenge}" /><input type="hidden" name="counter" />
    <noscript><p class="notice warn">${t.t("form.noJavascript")}</p></noscript>`;

/** Above a page shown again after its form was refused (`key`, the reason): its fresh challenge lets the visitor try again. */
export const refusedNotice = (t: Translator, key = "error.generic"): SafeHtml =>
  html`<p class="notice warn" role="alert">${t.t(key)}</p>`;
