// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The signing page (steps revealed in turn by the page module) and the withdrawal page. */
import { documentText, textLocaleFor, type PetitionDocument, type Translator } from "@petitions/core";
import { html, type SafeHtml, addressedTo, boldLead, fieldInputs, icon } from "@petitions/rendering";
import { recoveryCode } from "./recovery-code.ts";
import { stepBars } from "./steps.ts";
import { privacyAside, statusRegion } from "./layout.ts";
import { sealingExample } from "./sealing-example.ts";
import { drawnQr, sharingControls, viewLink } from "./share.ts";

/**
 * The progress bar for the step where the device prepares what it sends. On slow devices a note appears
 * after a while (lib/site/dom.ts): it apologises for the wait and says why the device does this work itself.
 */
export function progressBlock(t: Translator): SafeHtml {
  return html`<div id="proof-progress" class="hidden">
    <label for="progress-bar" id="progress-label"></label><progress id="progress-bar" max="100" value="0"></progress>
    <p
      id="progress-slow"
      class="small hidden"
      role="status"
      aria-live="polite"
      data-message="${t.t("sign.slowDevice")}"
    ></p>
  </div>`;
}

/** `quiet`: a small fold among others under a form's button, instead of a section-level disclosure. */
function emailWaitExplainer(t: Translator, showPrivacyTimingHint = false, quiet = false): SafeHtml {
  return html`<details class="${quiet ? "signing-more" : "disclosure"} email-wait-explainer">
    <summary>${t.t("sign.email.why")}</summary>
    <p>${t.t("sign.email.why.body")}</p>
    ${showPrivacyTimingHint ? html`<p>${t.t("sign.email.privateHint")}</p>` : ""}
  </details>`;
}

/** Where an emailed link must be opened, wherever we tell someone to open one: the one instruction, its first line in bold. */
function sameDeviceNote(t: Translator): SafeHtml {
  return boldLead(t.t("common.sameDevice"));
}

/**
 * The card after an email request is accepted, for a signature and for a withdrawal: the steps, when the link
 * is due (the page script fills `#wait-eta`, for the window the person chose), why it takes a moment, and the
 * help entry. `details` goes under the wait, `after` outside the card.
 */
function waitCard(
  t: Translator,
  text: { lastStep: string; next: string },
  details: SafeHtml | "" = "",
  after: SafeHtml | "" = "",
): SafeHtml {
  return html`<section id="waiting" class="waiting hidden" aria-labelledby="waiting-title">
    <div class="wait-card">
      <h2 id="waiting-title" tabindex="-1">${t.t("sign.wait.heading")}</h2>
      <ol class="wait-steps">
        <li class="done"><span>${t.t("sign.wait.step1")}</span></li>
        <li class="current" aria-current="step"><span>${sameDeviceNote(t)}</span></li>
        <li><span>${text.lastStep}</span></li>
      </ol>
      <p class="wait-eta" id="wait-eta">${t.t("sign.email.wait")}</p>
      ${details}
      <p class="small muted">${text.next}</p>
      ${emailWaitExplainer(t, true)}
      <p class="small"><a href="/ajuda?sec=assinantes#confirmEmail">${t.t("share.confirmHelp")}</a></p>
    </div>
    ${after}
  </section>`;
}

/** A new account's recovery code, shown once its signature is done or waiting for its email. */
function recoveryBox(t: Translator): SafeHtml {
  return html`<section id="recovery-box" class="card hidden" aria-labelledby="recovery-title">
    <h2 id="recovery-title">${t.t("recovery.title")}</h2>
    <p>${t.t("recovery.saveAccount")}</p>
    ${recoveryCode(t, "recovery-code")}
    <p class="notice warn hidden" id="recovery-no-prf">${t.t("auth.noPrf")}</p>
  </section>`;
}

/** `guest`: this petition takes signatures by email without an account, and the site has them switched on. */
export function signView(
  t: Translator,
  document: PetitionDocument,
  slug: string,
  authorName: string,
  origin: string,
  guest: boolean,
  language = t.locale,
  received: SafeHtml | "" = "",
  steps = stepBars(),
): SafeHtml {
  language = textLocaleFor(document, language);
  const { title } = documentText(document, language);
  return html`<div class="signing-layout">
    <div id="signing-header" class="signing-header">
      <p class="back-link"><a href="/${slug}">${icon("arrowLeft")} ${t.t("sign.back")}</a></p>
      <h1 lang="${language}">${title}</h1>
      <p>${addressedTo(t, document)}</p>
      <noscript><p class="notice warn">${t.t("sign.noJavascript")}</p></noscript>
    </div>
    <div class="signing-flow card" data-phase="1">
      ${steps.sign(t)}
      <h2 id="signing-title">${icon("pen")} ${t.t("sign.heading")}</h2>
      ${statusRegion()} ${statusRegion("not-logged")}
      <section id="step-1" aria-labelledby="step-1-title">
        <h2 id="step-1-title" class="visually-hidden" tabindex="-1">${t.t("sign.step1")}</h2>
        <div id="returning" class="card returning-signer hidden">
          <p>${t.t("sign.returningFirst")}</p>
          <button type="button" id="prefill">${t.t("sign.prefill")}</button>
        </div>
        <form id="record-form" method="post" novalidate>
          ${fieldInputs(t, document.signerFields, "f", true)}
          <label class="check signing-consent"
            ><input type="checkbox" id="consent" required />${t.t("sign.consent", { author: authorName })}</label
          >
          <p class="consent-next hidden" id="consent-next">${t.t("sign.consent.next")}</p>
          <label class="check save-details${guest ? " hidden" : ""}"
            ><input type="checkbox" id="save-details" aria-describedby="save-details-help" />${icon("lock")}
            <span>${t.t("sign.saveDetails")} <span class="muted">(${t.t("fields.optional")})</span></span></label
          >
          <details>
            <summary>${t.t("sign.consent.more")}</summary>
            <p class="small signing-why">${t.t("sign.whyDetails")}</p>
            <p class="small save-details-help${guest ? " hidden" : ""}" id="save-details-help">
              ${t.t("sign.saveDetails.help")}
            </p>
            <p class="small signing-data-notice">${t.t("sign.dataNotice")}</p>
            <p class="small">${t.t("sign.consent.help")}</p>
            ${document.authorDetails ? html`<p class="small"><a href="/${slug}/autor">${t.t("contact.title")}</a></p>` : ""}
          </details>
          <div class="actions">
            <button type="submit" id="continue" disabled aria-describedby="continue-why">
              ${t.t("sign.continue")}
            </button>
            <p class="disabled-why small" id="continue-why">${t.t("sign.continue.why")}</p>
          </div>
        </form>
        <p class="small ok-text hidden" id="locked">${icon("check")} ${t.t("sign.locked")}</p>
      </section>
      <section id="step-2" class="hidden" aria-labelledby="step-2-title">
        <h2 id="step-2-title" tabindex="-1">${t.t("sign.step2")}</h2>
        <div class="account-entry" id="account-choices">
          <button type="button" id="sign-in">${t.t("sign.returning")}</button>
          ${
            guest
              ? html`<button type="button" class="link" id="guest-email">${t.t("sign.guest.byEmail")}</button>`
              : html`<button type="button" class="secondary" id="create-account">${t.t("sign.createAccount")}</button>`
          }
        </div>
        <p class="small muted">${t.t("help.passkey.body")}</p>
        <details class="signing-help" id="account-help">
          <summary>${t.t("sign.accountHelp")}</summary>
          <p>${t.t("sign.accountHelp.body")}</p>
        </details>
        ${progressBlock(t)}
      </section>
      <section id="step-3" class="hidden" aria-labelledby="step-3-title">
        <h2 id="step-3-title" tabindex="-1">${t.t("sign.step3")}</h2>
        <p class="notice hidden" id="earlier-waiting">${t.t("sign.earlierWaiting")}</p>
        <form id="confirm-form" novalidate>
          <div id="email-box">
            <label for="email">${t.t("sign.email.address")}</label>
            <input id="email" type="email" autocomplete="email" inputmode="email" maxlength="254" />
            <p class="small">${sameDeviceNote(t)}</p>
          </div>
          <div class="signing-folds">
            <details class="signing-more signing-privacy">
              <summary>${t.t("sign.privacyOptions")}</summary>
              <p>${t.t("sign.email.notStored")}</p>
              <label class="check"
                ><input
                  type="checkbox"
                  id="more-private"
                  aria-describedby="more-private-help"
                />${t.t("sign.email.private")}</label
              >
              <p id="more-private-help">${t.t("sign.email.privateHint")}</p>
              <p class="muted">${t.t("sign.differentNetwork")}</p>
            </details>
          </div>
          <p id="email-delay"><strong>${t.t("sign.email.wait")}</strong></p>
          <div class="actions">
            <button type="submit" id="submit" aria-describedby="email-delay">${t.t("sign.submit")}</button>
          </div>
          <div class="signing-folds">${emailWaitExplainer(t, false, true)}</div>
          ${
            guest
              ? html`<p class="hidden" id="guest-account">
                  <button type="button" class="link" id="guest-sign-in">${t.t("sign.guest.haveAccount")}</button>
                </p>`
              : ""
          }
        </form>
      </section>
      <section id="done" class="hidden" aria-live="polite">
        ${completion(received, html`<p class="notice" id="done-message" tabindex="-1"></p>`)}
        <p class="small muted hidden" id="also-waiting">${t.t("sign.alsoWaiting")}</p>
        ${waitCard(
          t,
          { lastStep: t.t("sign.wait.step3"), next: t.t("sign.emailSent.next") },
          "",
          html`<div class="wait-share">
            <h3 id="wait-share-title">${t.t("sign.wait.shareHeading")}</h3>
            ${sharingControls(t, { url: `${origin}/${slug}`, title }, drawnQr(t), { after: viewLink(t, `${origin}/${slug}`) })}
          </div>`,
        )}
        ${recoveryBox(t)}
        <section id="author-thanks" class="author-thanks hidden" aria-label="${t.t("thanks.author")}"></section>
        ${completionShare(t)}
        <p>
          <a href="/${slug}">${t.t("sign.back")}</a> ·
          <a href="/conta#signatures">${t.t("account.signatures")}</a>
        </p>
      </section>
    </div>
    ${privacyAside(
      t,
      sealingExample(t, html`<p class="sealing-example-step">${t.t("aside.example.unlock")}<br />${authorName}</p>`),
    )}
  </div>`;
}

/** `guest`: the petition took signatures without an account, whose signers withdraw by email or with a code. */
export function withdrawView(
  t: Translator,
  /** Undefined while the petition is hidden. */
  document: PetitionDocument | undefined,
  slug: string,
  guest = false,
): SafeHtml {
  return html`${document ? html`<p class="back-link"><a href="/${slug}" lang="${document.locale}">${icon("arrowLeft")} ${document.title}</a></p>` : html`<p class="notice warn">${t.t("moderation.withdrawHidden")}</p>`}
    <h1>${t.t("withdraw.title")}</h1>
    <noscript><p class="notice warn">${t.t("sign.noJavascript")}</p></noscript>
    <p>${t.t("withdraw.explain")}</p>
    ${statusRegion()} ${progressBlock(t)} ${guest ? guestWithdrawForm(t) : ""}
    ${guest ? html`<h2 id="withdraw-account-title">${t.t("withdraw.account.title")}</h2>` : ""}
    <div class="actions">
      <button type="button" id="withdraw">${t.t("withdraw.button")}</button>
    </div>
    <div id="withdraw-email" class="hidden">
      <label for="email">${t.t("sign.email.address")}</label>
      <input id="email" type="email" autocomplete="email" inputmode="email" maxlength="254" />
      <p class="small">${sameDeviceNote(t)} ${t.t("withdraw.email.hint")}</p>
      <label class="check"><input type="checkbox" id="more-private" />${t.t("sign.email.private")}</label>
      <div class="actions">
        <button type="button" id="withdraw-email-send">${t.t("withdraw.email.send")}</button>
      </div>
    </div>
    <div aria-live="polite">
      ${waitCard(
        t,
        { lastStep: t.t("withdraw.wait.step3"), next: t.t("withdraw.wait.next") },
        html`<p>${t.t("withdraw.wait.to")} <strong id="wait-address"></strong></p>
          <p class="small muted">${t.t("withdraw.wait.caveat")}</p>`,
      )}
    </div>
    <p class="notice ok hidden" id="done-message" role="status"></p>`;
}

/** Withdrawing a signature made without an account: always by an emailed link, with a code from another device. */
function guestWithdrawForm(t: Translator): SafeHtml {
  return html`<section id="guest-withdraw" aria-labelledby="guest-withdraw-title">
    <h2 id="guest-withdraw-title">${t.t("withdraw.guest.title")}</h2>
    <p>${t.t("withdraw.guest.intro")}</p>
    <form id="guest-withdraw-form" novalidate>
      <label for="guest-email">${t.t("sign.email.address")}</label>
      <input id="guest-email" type="email" autocomplete="email" inputmode="email" maxlength="254" />
      <p class="small">${sameDeviceNote(t)} ${t.t("withdraw.email.hint")}</p>
      ${withdrawalCodeField(t)}
      <label class="check"><input type="checkbox" id="guest-more-private" />${t.t("sign.email.private")}</label>
      <div class="actions">
        <button type="submit" id="guest-withdraw-send">${t.t("withdraw.guest.send")}</button>
      </div>
    </form>
  </section>`;
}

/** The optional withdrawal code, folded: most guests withdraw from the browser they signed in. */
function withdrawalCodeField(t: Translator): SafeHtml {
  return html`<details class="signing-more" id="guest-code-fold">
    <summary>${t.t("withdraw.guest.haveCode")}</summary>
    <label for="guest-code">${t.t("withdraw.guest.code")}</label>
    <input id="guest-code" autocomplete="off" autocapitalize="characters" spellcheck="false" />
    <p class="small">${t.t("withdraw.guest.code.hint")}</p>
  </details>`;
}

/** Where a withdrawal confirmed by email lands (/retirar#<id>): the petition is known only to the device. */
export function withdrawConfirmView(t: Translator): SafeHtml {
  return html`<h1>${t.t("withdraw.title")}</h1>
    <noscript><p class="notice warn">${t.t("sign.noJavascript")}</p></noscript>
    ${statusRegion()} ${progressBlock(t)}
    <form id="guest-code-form" class="hidden" novalidate>
      ${withdrawalCodeField(t)}
      <div class="actions"><button type="submit">${t.t("withdraw.guest.useCode")}</button></div>
    </form>
    <p class="notice ok hidden" id="done-message" role="status"></p>
    <p class="small muted">${sameDeviceNote(t)}</p>`;
}

/**
 * The completion block, centred once the signature is received: the operator's illustration (`received`, else the
 * drawn tick), the message as a heading, and a line of thanks under it.
 */
const completion = (received: SafeHtml | "", message: SafeHtml, thanks = ""): SafeHtml =>
  html`<div class="completion">
    ${received}${message}
    <p id="done-next">${thanks}</p>
  </div>`;

/** The success screen's sharing, kept out of the page until then: its ids are also the waiting view's. */
const completionShare = (t: Translator): SafeHtml =>
  html`<section id="completion-share" class="completion-share hidden">
    <template>
      <h2>${t.t("share.keepGoing")}</h2>
      ${sharingControls(t, { url: "" }, drawnQr(t), { signed: true })}
      <p class="small muted completion-delay">${t.t("share.countDelay")}</p>
    </template>
  </section>`;

/** `#done` is emptied as the page is left (`guardPrivatePage`): what shows a code stays inside it. */
export function confirmView(t: Translator, received: SafeHtml | "" = "", steps = stepBars()): SafeHtml {
  return html`<div class="signing-flow" data-phase="3">
    <div id="signing-header" class="signing-header">
      <h1 id="signing-title">${t.t("confirm.title")}</h1>
      ${steps.confirm(t)}
    </div>
    <noscript><p class="notice warn">${t.t("sign.noJavascript")}</p></noscript>
    ${statusRegion()} ${progressBlock(t)}
    ${completion(
      received,
      html`<p class="notice ok hidden" id="done-message" role="status"></p>`,
      t.t("sign.successBody"),
    )}
    <section id="author-thanks" class="author-thanks hidden" aria-label="${t.t("thanks.author")}"></section>
    ${completionShare(t)}
    <p id="confirm-petition-link" class="hidden"></p>
    <div id="done" class="guest-next">
      <div>
        <section id="guest-account" class="card hidden" aria-labelledby="guest-account-title">
          <h2 id="guest-account-title">${t.t("confirm.guest.account")}</h2>
          <p>${t.t("confirm.guest.account.body")}</p>
          <div class="actions" id="guest-account-actions">
            <button type="button" id="guest-adopt">${t.t("sign.createAccount")}</button>
            <button type="button" class="secondary" id="guest-adopt-existing">
              ${t.t("confirm.guest.account.have")}
            </button>
          </div>
        </section>
      </div>
      <div>
        ${recoveryBox(t)}
        <section class="hidden" id="guest-code">
          <h2>${t.t("confirm.guest.code")}</h2>
          <p>${t.t("confirm.guest.code.body")}</p>
          ${recoveryCode(t, "guest-code-value")}
        </section>
      </div>
    </div>
    <div id="confirm-recovery" class="actions"></div>
    <p class="small muted" id="confirm-device-hint">${sameDeviceNote(t)}</p>
  </div>`;
}
