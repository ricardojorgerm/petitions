// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The box a code is shown in once, copied by a click anywhere on it (lib/account/recovery-code.ts). */
import type { Translator } from "@petitions/core";
import { html, icon, type SafeHtml } from "@petitions/rendering";

/** `id` is the code's own element, empty until the page has one. */
export const recoveryCode = (t: Translator, id: string): SafeHtml =>
  html`<div class="recovery-code">
    <span id="${id}"></span>
    <button
      type="button"
      class="link"
      data-touch="${t.t("recovery.copy.touch")}"
      data-mouse="${t.t("recovery.copy.mouse")}"
      data-copied="${t.t("recovery.copied")}"
    >
      ${icon("copy")}${icon("check")}<span role="status"></span>
    </button>
  </div>`;
