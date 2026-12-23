// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { authorIdentityView, type AuthorIdentity, html, icon, type SafeHtml } from "@petitions/rendering";
/** Author pages: delivery list (retrieval and the drawn list), its recipient's page, and lifecycle management. */
import { addDays, UPDATE_LIMITS, type AvailableTransitions, type Translator } from "@petitions/core";
import { formWorkFields } from "./form-work.ts";
import { statusRegion } from "./layout.ts";
import { passkeyHelp } from "./passkey-help.ts";

/** A shared list's recipient page: its script says the list's size, and saves it on the press. */
export function receivedListView(t: Translator): SafeHtml {
  return html`<h1>${t.t("delivery.received.title")}</h1>
    <noscript><p class="notice warn">${t.t("sign.noJavascript")}</p></noscript>
    <p id="received-note"></p>
    <p class="small muted">${t.t("delivery.received.keepOpen")}</p>
    ${statusRegion()}
    <div class="actions">
      <button type="button" id="save-list" disabled>${icon("download")} ${t.t("delivery.received.save")}</button>
    </div>`;
}

/** The petition's shared link: its status, the link once shown, and what to do with it (pages/shared-list.ts). */
const sharedLinkPanel = (t: Translator): SafeHtml =>
  html`<div id="shared-list" class="hidden">
    <p id="shared-list-status"></p>
    <div id="shared-list-field">
      <label for="shared-list-link">${t.t("delivery.share.made")}</label>
      <input id="shared-list-link" type="url" readonly />
    </div>
    <div class="actions even">
      <button type="button" class="secondary" id="shared-list-copy">${icon("copy")} ${t.t("share.copy")}</button>
      <button type="button" class="secondary" id="shared-list-show">${t.t("delivery.share.show")}</button>
      <button type="button" class="secondary" id="shared-list-extend">${t.t("delivery.share.extend")}</button>
      <button type="button" class="secondary danger" id="shared-list-delete">
        ${icon("trash")} ${t.t("delivery.share.delete")}
      </button>
    </div>
  </div>`;

export function deliveryView(
  t: Translator,
  input: {
    title: string;
    /** Earlier openings, which the public log shows. */
    listCount: number;
    /** The site keeps shared lists: the page offers to share one as a link. */
    listSharing: boolean;
  },
): SafeHtml {
  return html`<h1>${t.t("delivery.title", { title: input.title })}</h1>
    <noscript><p class="notice warn">${t.t("sign.noJavascript")}</p></noscript>
    <details class="small muted">
      <summary>${t.t("delivery.history")}</summary>
      <p>${t.t("delivery.count", { count: input.listCount })}</p>
    </details>
    ${statusRegion()}
    <form id="export-form">
      <fieldset id="export-controls" class="controls">
        <p class="hint">${t.t("delivery.duplicates")}</p>
        <fieldset id="export-fields">
          <legend>${t.t("delivery.fields")}</legend>
          <p class="hint">${t.t("delivery.fields.hint")}</p>
          <div id="export-field-choices"></div>
        </fieldset>
        <div class="actions even">
          <button type="submit" id="extract">${t.t("delivery.extract")}</button>
          <button type="button" class="secondary hidden" id="close-list">
            ${icon("close")} ${t.t("delivery.close")}
          </button>
        </div>
        <div id="opened-summary"></div>
      </fieldset>
    </form>
    <div id="render-progress" class="hidden">
      <label for="render-bar" id="render-label"></label><progress id="render-bar" max="100" value="0"></progress>
    </div>
    <button type="button" class="secondary hidden" id="cancel-render">
      ${icon("close")} ${t.t("delivery.cancel")}
    </button>
    <fieldset id="drawn-list" class="controls">
      <div id="list-file" class="hidden">
        <div class="actions even">
          <button type="button" id="download-pdf">${icon("download")} ${t.t("delivery.pdf")}</button>
          ${
            input.listSharing
              ? html`<button type="button" class="secondary hidden" id="share-list">
                  ${icon("share")} <span id="share-list-label"></span>
                </button>`
              : ""
          }
        </div>
        <p class="small muted" id="pdf-note">${t.t("delivery.pdfNote")}</p>
        ${input.listSharing ? html`<p class="small hidden" id="share-replace">${t.t("delivery.share.replace")}</p>` : ""}
      </div>
      ${input.listSharing ? sharedLinkPanel(t) : ""}
      <div id="pages" class="pages hidden">
        <nav class="pager">
          <button type="button" class="link" id="previous-page">
            ${icon("arrowLeft")} ${t.t("delivery.previousPage")}
          </button>
          <span aria-live="polite" id="preview-page-label"></span>
          <button type="button" class="link" id="next-page">${t.t("delivery.nextPage")} ${icon("arrowRight")}</button>
        </nav>
        <a id="download-page">${icon("download")}${t.t("delivery.savePage")}</a>
      </div>
    </fieldset>
    <div id="publish-count-box" class="hidden">
      <details>
        <summary>${t.t("delivery.publishCount")}</summary>
        <p class="small">${t.t("delivery.publishCount.hint")}</p>
        <div class="actions">
          <button type="button" class="secondary" id="publish-count">${t.t("delivery.publishCount")}</button>
        </div>
      </details>
    </div>`;
}

/** The public-update form, on the settings page and in the author tools; `main` where it is the page's next step. */
export function publicUpdateForm(t: Translator, main = true): SafeHtml {
  return html`<form id="update-form" class="card">
    <label for="update-type">${t.t("updates.type")}</label>
    <select id="update-type">
      <option value="progress">${t.t("updates.type.progress")}</option>
      <option value="response">${t.t("updates.type.response")}</option>
      <option value="outcome">${t.t("updates.type.outcome")}</option>
    </select>
    <div id="update-outcome-field" class="hidden">
      <label for="update-outcome">${t.t("updates.result")}</label>
      <select id="update-outcome">
        <option value="won">${t.t("updates.outcome.won")}</option>
        <option value="partial">${t.t("updates.outcome.partial")}</option>
        <option value="not-adopted">${t.t("updates.outcome.not-adopted")}</option>
      </select>
    </div>
    <label for="update-title">${t.t("updates.heading")}</label
    ><input id="update-title" maxlength="${UPDATE_LIMITS.title}" required />
    <label for="update-body">${t.t("updates.message")}</label
    ><textarea
      id="update-body"
      maxlength="${UPDATE_LIMITS.body}"
      required
      aria-describedby="update-guidance"
    ></textarea>
    <p class="hint" id="update-guidance">${t.t("updates.guidance")}</p>
    <label for="update-evidence">${t.t("updates.evidence")}</label
    ><input id="update-evidence" type="url" maxlength="${UPDATE_LIMITS.evidenceUrl}" placeholder="https://" />
    <label class="check"><input type="checkbox" id="update-public" required />${t.t("updates.publicConsent")}</label>
    <div class="actions">
      <button type="submit" id="publish-update" class="${main ? "" : "secondary"}">${t.t("updates.publish")}</button>
    </div>
  </form>`;
}

/**
 * Tools shown on the public petition page once its script confirms, through the session-checked author API,
 * that the viewer wrote it. The page itself never knows who is viewing.
 */
export function authorToolsView(t: Translator, petitionId: string): SafeHtml {
  return html`<section class="author-tools card" aria-labelledby="author-tools-title">
    <h2 id="author-tools-title">${t.t("authorTools.title")}</h2>
    ${statusRegion("author-tools-status")}
    <nav class="actions" aria-label="${t.t("authorTools.title")}">
      <button
        type="button"
        class="secondary"
        aria-expanded="false"
        aria-controls="author-tool-update"
        data-author-tool="update"
      >
        ${t.t("authorTools.update")}</button
      ><button
        type="button"
        class="secondary"
        aria-expanded="false"
        aria-controls="author-tool-goals"
        data-author-tool="goals"
      >
        ${t.t("authorTools.goals")}</button
      ><a class="button secondary" href="/autor/${petitionId}/gerir">${t.t("authorTools.settings")}</a
      ><a class="button secondary" href="/autor/${petitionId}/lista">${t.t("authorTools.list")}</a>
    </nav>
    <div id="author-tool-update" class="hidden">${publicUpdateForm(t)}</div>
    <form id="author-tool-goals" class="hidden">
      <label for="author-milestones">${t.t("create.milestones")}</label>
      <p class="hint" id="author-milestones-help">${t.t("authorTools.goals.help")}</p>
      <input id="author-milestones" inputmode="numeric" aria-describedby="author-milestones-help" />
      <button type="submit">${t.t("authorTools.save")}</button>
    </form>
    ${passkeyHelp(t)}
  </section>`;
}

/** The management page of a removed petition: a heading and a status line, with nothing of the petition in it. */
export function manageShellView(t: Translator): SafeHtml {
  return html`<h1>${t.t("manage.title", { title: "" })}</h1>
    ${statusRegion()}`;
}

export function manageView(
  t: Translator,
  input: {
    title: string;
    state: string;
    slug: string;
    petitionId: string;
    daysUntilPurge?: number | undefined;
    transitions: AvailableTransitions;
  },
): SafeHtml {
  const { extend, close, recordDelivery, reopen } = input.transitions;
  const warning =
    input.daysUntilPurge !== undefined && input.daysUntilPurge <= 30
      ? html`<p class="notice warn" role="status">
          ${t.t("manage.purgeWarning", { days: Math.max(0, input.daysUntilPurge) })}
        </p>`
      : "";
  return html`<h1>${t.t("manage.title", { title: input.title })}</h1>
    ${warning}
    <p class="manage-links">
      <span class="chip">${t.t(`petition.state.${input.state}`)}</span>
      <a class="inline-target" href="/${input.slug}">${t.t("manage.viewPublic")}</a>
      <a class="inline-target" href="/autor/${input.petitionId}/lista">${t.t("account.petitions.list")}</a>
    </p>
    ${statusRegion()}
    ${
      !["draft", "purged"].includes(input.state)
        ? html`<section id="update-tools" class="hidden">
            <h2>${t.t("updates.manage")}</h2>
            <p>${t.t("updates.separate")}</p>
            ${publicUpdateForm(t, !recordDelivery)}
            <div id="author-updates"></div>
          </section>`
        : ""
    }
    ${
      extend
        ? html`<form class="card" id="extend-form">
            <h2>${t.t("manage.extend")}</h2>
            <label for="new-closes-on">${t.t("create.closesOn")}</label
            ><input id="new-closes-on" type="date" min="${addDays(extend.from, 1)}" max="${extend.until}" required />
            <div class="actions">
              <button type="submit" class="secondary">${t.t("manage.extend")}</button>
            </div>
          </form>`
        : ""
    }
    ${
      close
        ? html`<div class="card">
            <h2>${t.t("manage.closeTitle")}</h2>
            <p class="hint">${t.t("manage.closeHelp")}</p>
            <div class="actions">
              <button type="button" class="secondary danger" id="close-now">${t.t("manage.close")}</button>
            </div>
          </div>`
        : ""
    }
    ${
      recordDelivery
        ? html`<form id="delivery-form" class="card">
            <h2>${t.t("manage.delivery")}</h2>
            <p class="small muted">${t.t("updates.authorReported")}</p>
            <label for="delivered-on">${t.t("manage.deliveredOn")}</label>
            <input
              id="delivered-on"
              type="date"
              min="${recordDelivery.from ?? ""}"
              max="${recordDelivery.until}"
              required
            />
            ${recordDelivery.asksAdmission ? html`<label for="admitted-on">${t.t("manage.admittedOn")}</label><input id="admitted-on" type="date" max="${recordDelivery.until}" />` : ""}
            <div class="actions"><button type="submit">${t.t("manage.delivery")}</button></div>
          </form>`
        : ""
    }
    ${
      reopen
        ? html`<form class="card" id="reopen-form">
            <h2>${t.t("manage.reopen")}</h2>
            <p>${t.t("manage.reopen.help")}</p>
            <label for="reopen-closes-on">${t.t("manage.deadline")}</label
            ><input type="date" id="reopen-closes-on" min="${addDays(reopen.from, 1)}" max="${reopen.until}" required />
            <div class="actions"><button type="submit" class="secondary">${t.t("manage.reopen")}</button></div>
          </form>`
        : ""
    }`;
}

export function profileView(
  t: Translator,
  profile: {
    identity?: AuthorIdentity | undefined;
    displayName: string;
    bio: string;
    website: string;
    handle: string;
    memberSince: string;
    contactRelay: boolean;
    contact?: string;
    contactPath?: string;
    contactChallenge?: string;
  },
  counts: { petitions: number; undertakings: number; retrievals: number },
  petitions: readonly { slug: string; title: string }[],
): SafeHtml {
  const website = /^https?:\/\//.test(profile.website) ? profile.website : "";
  return html`<h1>${profile.identity?.name ?? profile.displayName}</h1>
    ${authorIdentityView(t, profile.identity ?? { name: profile.displayName, status: "unverified", handle: profile.handle })}
    <p class="muted">${t.t("profile.memberSince", { day: t.day(profile.memberSince) })}</p>
    ${profile.bio ? html`<p>${profile.bio}</p>` : ""}
    ${website ? html`<p><a href="${website}" rel="nofollow noopener noreferrer">${website}</a></p>` : ""}
    ${
      profile.contact && profile.contactPath
        ? html`<section>
            <h2>${t.t("contact.title")}</h2>
            <p>${t.t("contact.explain")}</p>
            <form method="post" action="${profile.contactPath}">
              ${formWorkFields(t, profile.contactChallenge ?? "")}
              <button type="submit" disabled>${t.t("contact.show")}</button>
            </form>
          </section>`
        : ""
    }
    <ul class="facts">
      <li>${t.t("profile.petitions", { count: counts.petitions })}</li>
      <li>${t.t("profile.undertakings", { count: counts.undertakings })}</li>
      <li>${t.t("profile.retrievals", { count: counts.retrievals })}</li>
    </ul>
    <ul>
      ${petitions.map((petition) => html`<li><a href="/${petition.slug}">${petition.title}</a></li>`)}
    </ul>`;
}
