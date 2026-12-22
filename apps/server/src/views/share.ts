// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Sharing controls: two main buttons, then folding sections whose tools load as each opens (lib/sharing). */
import type { Translator } from "@petitions/core";
import { html, type SafeHtml, icon } from "@petitions/rendering";
import { statusRegion } from "./layout.ts";

/** The QR code as the site's own picture: a public page's, which works without scripts. */
export const downloadedQr = (t: Translator, slug: string): SafeHtml =>
  html`<a id="share-qr" class="button secondary" href="/${slug}/partilhar/qr.png" download
    >${icon("download")} ${t.t("share.qr")}</a
  >`;

/** The QR code drawn in the browser, where fetching it would follow the person's steps. */
export const drawnQr = (t: Translator): SafeHtml =>
  html`<button type="button" id="share-qr" class="secondary">${icon("download")} ${t.t("share.qr")}</button>`;

export const viewLink = (t: Translator, url: string): SafeHtml =>
  html`<p><a id="share-view" href="${url}">${t.t("share.view")}</a></p>`;

/** The signer's own "I signed" image: a reason, a colour and a shape, drawn in the browser. */
const badgeTool = (t: Translator): SafeHtml =>
  html`<h3>${t.t("share.badgeHeading")}</h3>
    <label for="badge-reason">${t.t("share.badgeReason")}</label>
    <textarea
      id="badge-reason"
      rows="2"
      maxlength="120"
      required
      placeholder="${t.t("share.badgePlaceholder")}"
    ></textarea>
    <div class="badge-options">
      <div>
        <label for="badge-palette">${t.t("share.badgeColour")}</label>
        <select id="badge-palette">
          <option value="light">${t.t("share.badgeLight")}</option>
          <option value="dark">${t.t("share.badgeDark")}</option>
          <option value="green">${t.t("share.badgeGreen")}</option>
        </select>
      </div>
      <div>
        <label for="badge-shape">${t.t("share.badgeShape")}</label>
        <select id="badge-shape">
          <option value="card">${t.t("share.badgeRound")}</option>
          <option value="story">${t.t("share.badgeStory")}</option>
        </select>
      </div>
    </div>
    <div class="badge-preview" id="badge-preview"></div>
    <p class="small muted">${t.t("share.badgeHint")}</p>
    <div class="actions">
      <button type="button" class="secondary" id="badge-save" disabled>
        ${icon("download")} ${t.t("share.badgeSave")}
      </button>
      <button type="button" class="secondary" id="badge-send" disabled hidden>
        ${icon("share")} ${t.t("share.badgeShare")}
      </button>
    </div>`;

/** A folding section; its controls stay off until its tools have loaded (lib/sharing/sharing.ts). */
const section = (t: Translator, id: string, title: string, tools: SafeHtml, shown = true): SafeHtml =>
  html`<details class="disclosure${shown ? "" : " hidden"}" id="${id}">
    <summary>${t.t(title)}</summary>
    <fieldset class="controls" disabled>${tools}</fieldset>
  </details>`;

const messageTools = (t: Translator, signed: boolean): SafeHtml =>
  html`${signed ? html`<label class="check"><input type="checkbox" id="share-supported" />${t.t("share.supportedLabel")}</label>` : ""}
    <label for="share-message">${t.t("share.message")}</label>
    <textarea id="share-message" rows="3" maxlength="1000"></textarea>
    <div class="actions">
      <button type="button" id="share-message-send" class="secondary hidden">
        ${icon("share")} ${t.t("share.action")}
      </button>
      <button type="button" id="share-message-copy" class="secondary">
        ${icon("copy")} ${t.t("share.copyMessage")}
      </button>
    </div>
    <div class="actions">
      <button type="button" id="share-card" class="secondary">${t.t("share.card")}</button>
    </div>
    <div id="share-preview" class="share-preview hidden">
      <div class="actions">
        <button type="button" id="share-card-save" class="secondary">
          ${icon("download")} ${t.t("share.saveCard")}
        </button>
      </div>
    </div>`;

/** The controls for `url`, with one of the QR actions. `signed`: the success screen's, where sharing leads. */
export function sharingControls(
  t: Translator,
  { url, title = "" }: { url: string; title?: string },
  qr: SafeHtml,
  { signed = false, after = html`` }: { signed?: boolean; after?: SafeHtml } = {},
): SafeHtml {
  return html`<div class="sharing-controls" data-title="${title}">
    <div class="actions">
      <button type="button" id="share-native" class="${signed ? "" : "secondary "}hidden">
        ${icon("share")} ${t.t("share.petitionAction")}
      </button>
      <button type="button" id="copy-share" class="secondary hidden">${icon("copy")} ${t.t("share.copy")}</button>
    </div>
    <div class="${signed ? "hidden" : ""}">
      <label for="share-url">${t.t("share.url")}</label>
      <input id="share-url" type="url" readonly value="${url}" />
    </div>
    <div>
      ${signed ? section(t, "share-badge", "share.badge", badgeTool(t)) : ""}
      ${section(t, "share-words", "share.words", messageTools(t, signed), false)}
      ${section(
        t,
        "share-print",
        "share.print",
        html`<div class="actions">
          <button type="button" id="share-flyer" class="secondary hidden">
            ${icon("download")} ${t.t("share.flyer")}
          </button>
          ${qr}
        </div>`,
      )}
    </div>
    ${after}
  </div>`;
}
export function shareView(t: Translator, title: string, url: string, slug: string): SafeHtml {
  return html`<h1>${t.t("share.title")}</h1>
    <h2 id="share-petition-title">${title}</h2>
    ${statusRegion()} ${sharingControls(t, { url, title }, downloadedQr(t, slug), { after: viewLink(t, url) })}
    <p class="actions">
      <a class="button secondary" href="/${slug}/partilhar/preview.png?lang=${t.locale}" download="${slug}-cartao.png"
        >${icon("download")} ${t.t("share.cardWide")}</a
      >
      <a
        class="button secondary"
        href="/${slug}/partilhar/preview-square.png?lang=${t.locale}"
        download="${slug}-cartao-quadrado.png"
        >${icon("download")} ${t.t("share.cardSquare")}</a
      >
    </p>`;
}
