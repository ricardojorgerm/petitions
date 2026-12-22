// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import type { Translator } from "@petitions/core";
import { html, icon, type SafeHtml } from "@petitions/rendering";

/**
 * A fixed sample of what leaves the device: a typed name, then the same name as the site receives it, sealed, which
 * a page script plays from the name (lib/site/sealing-sample.ts). `end` closes the sample.
 */
export function sealingExample(t: Translator, end: SafeHtml | "" = ""): SafeHtml {
  return html`<div class="sealing-example">
    <p class="sub-label">${t.t("aside.example.typed")}</p>
    <p class="sealing-example-value">${t.t("aside.example.name")}</p>
    <p class="sealing-example-step">${icon("arrowDown")} ${t.t("aside.example.locked")}</p>
    <p class="sub-label">${t.t("aside.example.received")}</p>
    <p class="sealing-example-value code">
      <span class="sealing-sample" aria-hidden="true" data-typed="${t.t("aside.example.name")}"
        >q7#Kd9ø2!xLm4=vR8%tz1Wf</span
      >
      <span class="visually-hidden">${t.t("aside.example.scrambled")}</span>
    </p>
    ${end}
  </div>`;
}
