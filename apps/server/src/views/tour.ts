// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The welcome tour: three short steps in a native dialog, which theme.js opens (by itself on a browser's first visit
 * to the home page, else from a petition page's link). The steps share one grid cell, so the box keeps one size;
 * the ones not shown are inert, so they are neither read nor reached.
 */
import type { Translator } from "@petitions/core";
import { html, icon, type IconName, type SafeHtml } from "@petitions/rendering";
import { sealingExample } from "./sealing-example.ts";
import { iconText, type IconTexts } from "./text-icon.ts";

type Text = SafeHtml | string;
const point = ([name, text]: readonly [IconName, Text]) => html`<li>${icon(name)}<span>${text}</span></li>`;

/** The way into the tour from a petition, beside the operator's tip image where there is one. */
export function tourLink(t: Translator, tipImage: SafeHtml | "" | undefined): SafeHtml {
  const text = t.t("tour.link");
  const [question, action] = text.split("\n");
  if (!tipImage || !action) return html`<p class="small"><a id="tour-open" href="/ajuda">${text}</a></p>`;
  return html`<div class="tour-link">
    ${tipImage}
    <h2>${question}</h2>
    <a id="tour-open" class="button secondary" href="/ajuda">${action}</a>
  </div>`;
}

const languageMenu = (t: Translator, languages: readonly { locale: string; name: string; href: string }[]) =>
  html`<details class="sort-menu tour-languages">
    <summary>
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" /></svg
      ><span class="visually-hidden">${t.t("site.language")}:</span>
      ${languages.find(({ locale }) => locale === t.locale)?.name}
    </summary>
    <ul>
      ${languages.map(
        ({ locale, name, href }) =>
          html`<li>
            <a
              href="${href}"
              hreflang="${locale}"
              lang="${locale}"
              ${locale === t.locale ? html`aria-current="page"` : ""}
              >${name}</a
            >
          </li>`,
      )}
    </ul>
  </details>`;

/** `brand` is the header's mark and name; `guest`, whether the site takes signatures by email without an account. */
export function tourDialog(
  t: Translator,
  options: {
    brand: SafeHtml;
    guest: boolean;
    firstVisit: boolean;
    texts?: IconTexts | undefined;
    languages?: readonly { locale: string; name: string; href: string }[];
  },
): SafeHtml {
  const { texts, languages = [] } = options;
  const steps: {
    title: string;
    brand?: true;
    lead?: Text;
    points: (readonly [IconName, Text])[];
    /** Shown under the points. */
    below?: SafeHtml | "";
  }[] = [
    {
      title: "tour.welcome",
      brand: true,
      lead: iconText(t, "tour.welcome.lead", texts),
      points: [
        ["lock", t.t("tour.welcome.locked")],
        ["check", t.t("tour.welcome.unknown")],
      ],
      below: options.firstVisit && languages.length > 1 ? languageMenu(t, languages) : "",
    },
    {
      title: "tour.travels",
      points: [
        ["lock", t.t("tour.travels.device")],
        ["mail", iconText(t, "tour.travels.site", texts)],
        ["pen", t.t("tour.travels.author")],
      ],
      below: sealingExample(t),
    },
    {
      title: "tour.charge",
      points: [
        ...(options.guest ? [["mail", t.t("tour.charge.email")] as const] : []),
        ["check", iconText(t, "tour.charge.withdraw", texts)],
        ["lock", t.t("tour.charge.undertaking")],
      ],
    },
  ];
  const last = steps.length - 1;
  // Each step ends in its own buttons, at the same place: Next shows the next step, the last closes the dialog.
  const primary = (index: number) =>
    html`<button
      class="stack"
      ${index === 0 ? "autofocus" : ""}
      ${index < last ? html`type="button" data-step="${String(index + 1)}"` : ""}
    >
      <span ${index < last ? "" : "inert"}>${t.t("explore.next")}</span
      ><span ${index < last ? "inert" : ""}>${t.t("tour.done")}</span>
    </button>`;
  return html`<dialog
    id="tour"
    class="tour"
    aria-label="${t.t("nav.how")}"
    ${options.firstVisit ? "data-first-visit" : ""}
  >
    <form method="dialog" class="stack">
      <button class="link tour-close" aria-label="${t.t("tour.close")}">${icon("close")}</button>
      ${steps.map(
        (step, index) =>
          html`<section aria-labelledby="tour-${String(index)}" ${index ? "inert" : ""}>
            ${step.brand ? html`<p class="brand">${options.brand}</p>` : ""}
            <h2 id="tour-${String(index)}">
              <span class="visually-hidden">${t.t("sign.stepOf", { step: index + 1, total: steps.length })}</span>
              ${t.t(step.title)}
            </h2>
            ${step.lead ? html`<p class="lead">${step.lead}</p>` : ""}
            <ul class="check-list">
              ${step.points.map(point)}
            </ul>
            ${step.below ?? ""}
            <p class="tour-footer">
              <button class="link">${t.t("tour.skip")}</button>
              <span class="help-dots" aria-hidden="true"
                >${steps.map((_, dot) => html`<span class="${dot < index ? "done" : dot === index ? "current" : ""}"></span>`)}</span
              >
              ${primary(index)}
            </p>
          </section>`,
      )}
    </form>
  </dialog>`;
}
