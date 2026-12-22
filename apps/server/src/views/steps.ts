// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A flow's steps (`site.stepStyle`): a list of all of them, or one line naming the current one ("Step 1 of 6 ·
 * Text"). Both are the same list, with the same step marked current for the page's script and for screen readers.
 */
import type { SiteConfig, Translator } from "@petitions/core";
import { html, progressLabelKey, type SafeHtml } from "@petitions/rendering";

type StepStyle = SiteConfig["site"]["stepStyle"];
/** A step's own attributes, and its short name. */
type Step = readonly [attributes: SafeHtml, name: string];

const bar = (t: Translator, style: StepStyle, steps: readonly Step[], id?: string): SafeHtml =>
  html`<ol
    class="steps${style === "compact" ? " compact" : ""}"
    role="list"
    ${id ? html`id="${id}"` : ""}
    aria-label="${t.t("sign.steps")}"
  >
    ${steps.map(([attributes, name], index) => html`<li ${attributes}><span class="visually-hidden step-of">${t.t(style === "compact" ? "sign.stepOf.line" : "sign.stepOf", { step: index + 1, total: steps.length })} </span><span class="step-number">${index + 1} · </span><span class="step-name">${name}</span></li>`)}
  </ol>`;

/** The step bars of a site, in its style. */
export const stepBars = (style: StepStyle = "list") => {
  /** The signing flow's three steps at `current`; the page's script moves it on and renames the steps. */
  const signing = (t: Translator, current: 1 | 3) =>
    bar(
      t,
      style,
      ([1, 2, 3] as const).map((index) => [
        html`id="step-indicator-${index}" class="${index < current ? "done" : ""}"
        ${index === current ? html`aria-current="step"` : ""}`,
        t.t(progressLabelKey(index, false)),
      ]),
    );
  return {
    /** The editor's six steps; its script marks the current one. */
    editor: (t: Translator) =>
      bar(
        t,
        style,
        [1, 2, 3, 4, 5, 6].map((step) => [
          html`data-step-indicator="${step}" aria-label="${step}: ${t.t(`create.step${step}`)}"`,
          t.t(`create.progress${step}`),
        ]),
        "editor-steps",
      ),
    confirm: (t: Translator) => signing(t, 3),
    /** The signing page draws its steps only as the one line. */
    sign: (t: Translator): SafeHtml | "" => (style === "compact" ? signing(t, 1) : ""),
  };
};
export type StepBars = ReturnType<typeof stepBars>;
