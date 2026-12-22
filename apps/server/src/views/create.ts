// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Private author preparation, editor, review and final signature. */
import { languageName, SLUG_PATTERN, type FieldDefinition, type Translator } from "@petitions/core";
import { fieldInputs, fieldLabelText, icon, html, raw, type SafeHtml } from "@petitions/rendering";
import { recoveryCode } from "./recovery-code.ts";
import { statusRegion } from "./layout.ts";
import { stepBars, type StepBars } from "./steps.ts";
interface CreateViewInput {
  catalog: readonly FieldDefinition[];
  defaultFieldIds: readonly string[];
  recipients: readonly { id: string; name: string }[];
  locales: readonly string[];
  guidePath: string;
  undertakingText: string;
  allowCustomFields: boolean;
  /** The site takes signatures without an account: the author chooses whether this petition does. */
  siteAllowsGuestSignatures: boolean;
  /** The operator's illustration: it heads a writing tip beside the first step. */
  tipImage?: SafeHtml | "";
  /** The step bars in the site's style. */
  steps?: StepBars;
}
export function createView(t: Translator, input: CreateViewInput): SafeHtml {
  const hint = (id: string, key: string) => html`<p class="hint" id="${id}-help">${t.t(key)}</p>`;
  const renderTextInput = (id: string, label: string, help: string, max: number, required = true) =>
    html`<label for="${id}">${t.t(label)}</label>${hint(id, help)}<input
        id="${id}"
        maxlength="${max}"
        ${required ? raw("required") : ""}
        aria-describedby="${id}-help"
      />`;
  return html`<h1>${t.t("create.title")}</h1>
    <noscript><p>${t.t("sign.noJavascript")}</p></noscript>${statusRegion()}
    <section class="card" id="preparation">
      <h2>${t.t("create.prepare")}</h2>
      <ul class="check-list preparation-topics">
        ${["text", "fields", "responsibility", "access", "publish"].map((key) => html`<li>${icon("check")} <span>${t.t(`create.prepare.${key}`)}${key === "text" ? html` <a href="${input.guidePath}">${t.t("create.guide")}</a>` : ""}</span></li>`)}
      </ul>
      <div id="signed-out">
        <div class="account-entry">
          <button type="button" id="sign-in">${t.t("account.signIn")}</button
          ><button type="button" class="secondary" id="create-account">${t.t("account.create")}</button>
        </div>
      </div>
      <div id="prepare-account" class="hidden">
        <div id="recovery-needed" class="hidden">
          <p>${t.t("create.recovery.needed")}</p>
          <button type="button" id="prepare-recovery">${t.t("create.recovery.make")}</button>
        </div>
        <div id="recovery-box" class="hidden">
          <p>${t.t("recovery.saveAccount")}</p>
          ${recoveryCode(t, "recovery-code")}
          <label class="check"><input type="checkbox" id="recovery-saved" />${t.t("recovery.saved")}</label>
        </div>
        <button type="button" id="begin" disabled>${t.t("create.begin")}</button>
      </div>
    </section>
    <section id="draft-picker" class="hidden">
      <h2>${t.t("create.pick")}</h2>
      <p id="no-drafts" class="hidden">${t.t("create.noDrafts")}</p>
      <ul id="draft-list" class="draft-list"></ul>
      <button type="button" id="new-draft">${t.t("create.newDraft")}</button>
    </section>
    <div id="editor-workspace">
      <form id="editor" class="hidden" novalidate>
        <p class="back-link">
          <button type="button" class="link" id="choose-draft">
            ${icon("arrowLeft")} ${t.t("create.chooseDraft")}
          </button>
        </p>
        ${(input.steps ?? stepBars()).editor(t)}

        <div id="editor-errors" role="alert"></div>
        <section class="card" data-step="1">
          <h2 tabindex="-1">1 · ${t.t("create.step1")}</h2>
          ${renderTextInput("title", "create.field.title", "create.title.help", 200)}
          <p class="counter small" id="title-count" aria-live="polite"></p>
          ${renderTextInput("recipient", "create.recipient", "create.recipient.hint", 300)}<datalist
            id="recipient-suggestions"
          >
            ${input.recipients.map((recipient) => html`<option value="${recipient.name}"></option>`)}
          </datalist>
          <label for="summary">${t.t("create.field.summary")}</label
          >${hint("summary", "create.field.summary.hint")}<textarea
            id="summary"
            required
            maxlength="1000"
            rows="3"
            aria-describedby="summary-help"
          ></textarea>
          <p class="counter small" id="summary-count" aria-live="polite"></p>
          <h3>${t.t("create.sections")}</h3>
          <p class="hint">${t.t("create.text.help")}</p>
          <div id="sections"></div>
          <template id="section-template"
            ><fieldset class="section card">
              <label>${t.t("create.section.title")}<input class="section-title" maxlength="200" required /></label
              ><label
                >${t.t("create.section.body")}<textarea class="section-body" rows="6" maxlength="20000"></textarea>
              </label>
              <p class="hint">${t.t("create.section.body.hint")}</p>
              <div class="section-tools">
                <button type="button" class="link section-up">${icon("arrowUp")} ${t.t("create.section.up")}</button
                ><button type="button" class="link section-down">
                  ${icon("arrowDown")} ${t.t("create.section.down")}</button
                ><button type="button" class="link section-remove">
                  ${icon("trash")} ${t.t("create.section.remove")}
                </button>
              </div>
            </fieldset></template
          >
          <button type="button" class="secondary" id="add-section">${t.t("create.section.add")}</button>
          <label for="locale">${t.t("create.locale")}</label>${hint("locale", "create.locale.help")}<select
            id="locale"
            aria-describedby="locale-help"
          >
            ${input.locales.map((locale) => html`<option value="${locale}">${languageName(locale, t.locale)}</option>`)}
          </select>
          <details id="translations-settings">
            <summary>${t.t("create.translations")}</summary>
            <p class="hint">${t.t("create.translation.help")}</p>
            <div id="translations"></div>
            <label for="translation-language">${t.t("create.translation.language")}</label>
            <select id="translation-language"></select>
            <div class="actions">
              <button type="button" class="secondary" id="add-translation">${t.t("create.translation.add")}</button>
            </div>
          </details>
          <p class="notice">${t.t("create.frozenInfo")}</p>
        </section>
        <section class="card hidden" data-step="2">
          <h2 tabindex="-1">2 · ${t.t("create.step2")}</h2>
          <label for="slug">${t.t("create.slug")}</label>${hint("slug", "create.slug.hint")}
          <div class="address-completion">
            <span id="slug-prefix" aria-hidden="true"></span>
            <input
              id="slug"
              required
              pattern="${SLUG_PATTERN.source}"
              maxlength="80"
              aria-describedby="slug-help slug-completion-help slug-status"
            />
          </div>
          <p id="slug-completion-help" class="visually-hidden"></p>
          <p id="slug-status" class="small" role="status"></p>
          <div id="goals-field">
            <label for="milestones">${t.t("create.milestones")}</label
            >${hint("milestones", "create.milestones.hint")}<input
              id="milestones"
              inputmode="numeric"
              aria-describedby="milestones-help"
            />
            <div id="goal-example" class="goal-example hidden">
              <p id="goal-example-help" class="visually-hidden">${t.t("create.goals.exampleHelp")}</p>
              <div class="goal-example-heading">
                <span class="small muted">${t.t("create.goals.simulation")}</span>
                <span id="goal-example-count" class="goal-example-count" aria-hidden="true"></span>
                <button type="button" class="link" id="goal-example-toggle" aria-describedby="goal-example-help">
                  ${t.t("create.goals.pause")}
                </button>
              </div>
              <div class="goal-example-track" aria-hidden="true"><span id="goal-example-fill"></span></div>
              <ol class="goal-steps" id="goal-steps" aria-label="${t.t("create.milestones")}"></ol>
            </div>
          </div>
          <label for="closes-on">${t.t("create.closesOn")}</label>${hint("closes-on", "create.closes.help")}<input
            id="closes-on"
            type="date"
            required
            aria-describedby="closes-on-help"
          />
          <label class="check"
            ><input type="checkbox" id="reopen-allowed" aria-describedby="reopen-help" />${t.t("create.reopen")}</label
          >
          <p class="hint" id="reopen-help">${t.t("create.reopen.help")}</p>
          ${
            input.siteAllowsGuestSignatures
              ? html`<label class="check"
                    ><input type="checkbox" id="guest-signatures" aria-describedby="guest-signatures-help" />${t.t(
                      "create.guestSignatures",
                    )}</label
                  >
                  <p class="hint" id="guest-signatures-help">${t.t("create.guestSignatures.help")}</p>`
              : ""
          }
          <label for="thank-you">${t.t("create.thankYou")}</label>
          ${hint("thank-you", "create.thankYou.help")}
          <textarea id="thank-you" rows="3" maxlength="1000" aria-describedby="thank-you-help"></textarea>
          <div id="thank-you-translations"></div>
        </section>
        <section class="card hidden" data-step="3">
          <h2 tabindex="-1">3 · ${t.t("create.step3")}</h2>
          ${input.catalog.map(
            (field) =>
              html`<fieldset class="field-choice">
                <legend>${fieldLabelText(t, field)}</legend>
                <label class="check"
                  ><input
                    type="checkbox"
                    name="field"
                    value="${field.id}"
                    ${input.defaultFieldIds.includes(field.id) ? raw("checked") : ""}
                  />${t.t("create.requestField")}</label
                >
                <div class="field-dependent">
                  <label class="check"
                    ><input
                      type="checkbox"
                      name="required"
                      value="${field.id}"
                      ${field.required ? raw("checked") : ""}
                    />${t.t("create.requiredForSigners")}</label
                  >
                  <p class="hint">
                    ${(() => {
                      const authorKey = field.helpKey ? `${field.helpKey}.author` : undefined;
                      if (authorKey && t.t(authorKey) !== authorKey) return t.t(authorKey);
                      return field.helpKey ? t.t(field.helpKey) : t.t("create.custom.help");
                    })()}
                  </p>
                  ${field.area ? html`<area-config id="area-config" data-catalog="${field.area.catalog}"></area-config>` : ""}
                  ${field.area ? html`<p class="hint" id="area-required-note" hidden>${t.t("fields.area.requiredNote")}</p>` : ""}
                  ${field.address ? html`<address-config id="address-config"></address-config>` : ""}
                  ${field.address ? html`<p class="hint" hidden>${t.t("fields.address.requiredNote")}</p>` : ""}
                  ${field.recommended ? html`<p class="hint">${t.t(field.recommended.reasonKey)}</p>` : ""}
                </div>
              </fieldset>`,
          )}
          <p class="notice warn hidden" id="recommended-warning">${t.t("create.missingRecommended")}</p>
          ${
            input.allowCustomFields
              ? html`<div id="custom-fields"></div>
                  <button type="button" class="secondary" id="add-custom">${t.t("create.custom.add")}</button>`
              : ""
          }
        </section>
        <section class="card hidden" data-step="4">
          <h2 tabindex="-1">4 · ${t.t("create.step4")}</h2>
          <p>${t.t("create.display.help")}</p>
          <div id="profile-selected" class="hidden">
            <div id="profile-card"></div>
            <p class="hint">
              ${t.t("create.profile.fixed")} <a href="/conta#perfil">${t.t("create.profile.change")}</a>
            </p>
          </div>
          <div id="profile-new" class="hidden">
            <p>${t.t("create.profile.new")}</p>
            <div data-identity-slot="profile-create"></div>
            ${renderTextInput("author-name", "create.authorName", "create.authorName.help", 80)}
            <label for="author-handle">${t.t("account.profile.handle")}</label
            >${hint("author-handle", "account.profile.handle.help")}<input
              id="author-handle"
              pattern="[a-z0-9\\-]{3,40}"
              maxlength="40"
              required
              aria-describedby="author-handle-help"
            />
            ${renderTextInput("author-contact", "create.contact", "create.contact.help", 200)}
            <label for="author-description">${t.t("create.description")}</label
            >${hint("author-description", "create.description.help")}<textarea
              id="author-description"
              maxlength="1000"
              rows="3"
              aria-describedby="author-description-help"
            ></textarea>
          </div>
          <div data-identity-slot="editor"></div>
        </section>
        <section class="hidden" data-step="5">
          <h2 tabindex="-1">5 · ${t.t("create.step5")}</h2>
          <p class="notice">${t.t("create.review.help")}</p>
          <p class="review-address">
            <span class="muted">${t.t("create.reviewAddress")}</span> <span class="chip" id="review-url"></span>
          </p>
          <p class="notice">${t.t("create.frozenInfo")}</p>
          <div id="review-document"></div>
        </section>
        <section class="hidden" data-step="6">
          <h2 tabindex="-1">6 · ${t.t("create.step6")}</h2>
          <h3>${t.t("create.firstSignature")}</h3>
          <p>${t.t("create.publishInfo")}</p>
          <div id="author-fields">
            ${fieldInputs(
              t,
              input.catalog.filter((field) => input.defaultFieldIds.includes(field.id)),
              "author",
            )}
          </div>
          <section class="author-agreement" aria-labelledby="author-responsibilities-title">
            <div class="author-agreement-summary" aria-describedby="undertaking-summary-note">
              <h3 id="author-responsibilities-title">${t.t("create.undertaking.summaryTitle")}</h3>
              ${t
                .t("create.undertaking.summary")
                .split("\n\n")
                .map((paragraph) => html`<p>${paragraph}</p>`)}
              <p class="small muted" id="undertaking-summary-note">${t.t("create.undertaking.summaryNote")}</p>
            </div>
            <div id="undertaking-full" class="author-agreement-full">
              ${raw(input.undertakingText.replace(/<h1(\s[^>]*)?>/g, "<h4$1>").replaceAll("</h1>", "</h4>"))}
            </div>
            <label class="check"
              ><input type="checkbox" id="undertaking" required />${t.t("create.undertaking.accept")}</label
            >
            ${statusRegion("publish-status")}
          </section>
          <details class="recovery-reminder hidden" id="recovery-reminder">
            <summary>${t.t("create.recoveryReminder.stillHave")}</summary>
            <p>${t.t("create.recoveryReminder")}</p>
            <p>
              <button type="button" class="link" id="reminder-new-recovery">${t.t("account.recovery.make")}</button>
            </p>
            <div id="reminder-recovery-box" class="hidden">
              <p>${t.t("recovery.saveAccount")}</p>
              ${recoveryCode(t, "reminder-recovery-code")}
            </div>
          </details>
        </section>
        <div class="actions editor-navigation">
          <button type="button" class="secondary" id="editor-back">${t.t("create.back")}</button
          ><button type="button" id="editor-next">${t.t("create.next")}</button
          ><button type="button" id="preview">${t.t("create.preview")}</button
          ><button type="button" id="to-sign" class="hidden">${t.t("create.toSign")}</button
          ><button type="submit" id="publish" class="hidden" aria-describedby="publish-hint">
            ${t.t("create.publish")}
          </button>
          <p class="hint publish-hint" id="publish-hint">${t.t("create.publishHint")}</p>
        </div>
      </form>
      <section class="live-preview hidden" id="live-preview" aria-labelledby="live-preview-title">
        <div class="live-preview-head">
          <h2 id="live-preview-title" tabindex="-1">${t.t("create.livePreview.title")}</h2>
        </div>
        <p class="hint">${t.t("create.livePreview.help")}</p>
        <div id="live-preview-page" class="live-preview-page"></div>
        <h3>${t.t("create.livePreview.card")}</h3>
        <div id="live-preview-card" class="live-preview-card"></div>
      </section>
      <aside class="editor-tools" aria-labelledby="editor-tools-title">
        ${
          input.tipImage
            ? html`<div class="writing-tip">
                ${input.tipImage}
                <h2>${t.t("create.tip.title")}</h2>
                <p>${t.t("create.tip.body")}</p>
              </div>`
            : ""
        }
        <h2 id="editor-tools-title">${t.t("create.draftTools")}</h2>
        <div class="editor-mode-switch">
          <button type="button" class="secondary" id="open-preview" aria-controls="live-preview" aria-expanded="false">
            ${t.t("create.livePreview.open")}
          </button>
          <button type="button" class="secondary hidden" id="close-preview" aria-controls="editor">
            ${t.t("create.livePreview.close")}
          </button>
        </div>
        <p id="draft-status" role="status" class="small"></p>
        <div class="actions">
          <button type="button" class="secondary" id="save-draft">${t.t("create.saveDraft")}</button
          ><button type="button" class="secondary hidden" id="copy-draft">${t.t("create.copy")}</button>
        </div>
        <p id="undo-notice" class="undo-notice small hidden" role="status">
          <span id="undo-message"></span> <button type="button" class="link" id="undo">${t.t("create.undo")}</button>
        </p>
      </aside>
    </div>`;
}
