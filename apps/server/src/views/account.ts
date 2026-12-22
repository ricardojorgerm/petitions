// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Account page: cards filled by the page module once the keyring is unlocked. */
import type { Translator } from "@petitions/core";
import { html, type SafeHtml, icon, localIdentityPath } from "@petitions/rendering";
import type { ServerDependencies } from "../dependencies.ts";
import { recoveryCode } from "./recovery-code.ts";
import { statusRegion } from "./layout.ts";

export function accountView(t: Translator, extensions: ServerDependencies["accountExtensions"] = []): SafeHtml {
  return html`<div class="account-header">
      <h1>
        <span class="title-signed-out">${t.t("account.title.signedOut")}</span
        ><span class="title-signed-in">${t.t("account.title")}</span>
      </h1>
      <button type="button" class="secondary hidden" id="sign-out">${t.t("auth.signOut")}</button>
    </div>
    <noscript><p class="notice warn">${t.t("sign.noJavascript")}</p></noscript>
    ${statusRegion()}
    <div id="signed-out" class="account-choices">
      <section class="primary-choice">
        <h2>${t.t("account.noSignup.have")}</h2>
        <div class="actions">
          <button type="button" id="sign-in">${t.t("account.signIn")}</button>
        </div>
        <p class="small">${t.t("account.signIn.hint")}</p>
        <p class="small muted">${t.t("help.passkey.body")}</p>
        <details id="recover-account">
          <summary>${t.t("recovery.use")}</summary>
          <p class="small muted">${t.t("recovery.what")}</p>
          <label for="recovery-input">${t.t("recovery.enter")}</label
          ><input id="recovery-input" autocomplete="off" spellcheck="false" />
          <div class="actions">
            <button type="button" class="secondary" id="recover">${t.t("recovery.use")}</button>
          </div>
        </details>
      </section>
      <section id="no-signup">
        <h2>${t.t("account.noSignup.title")}</h2>
        <p>${t.t("account.noSignup.intro")}</p>
        <div class="actions">
          <a class="button secondary" href="/">${t.t("account.noSignup.signLink")}</a
          ><a class="button secondary" href="/criar">${t.t("account.noSignup.createLink")}</a>
        </div>
      </section>
    </div>
    <div id="signed-in" class="hidden">
      <nav class="account-menu" aria-label="${t.t("account.menu")}">
        ${[
          ["activity", "account.activity"],
          ["details", "account.details"],
          ["security", "account.security"],
        ].map(([id, key]) => html`<a href="#${id}">${t.t(key!)}</a>`)}
      </nav>
      <section id="activity" aria-labelledby="activity-title">
        <h2 id="activity-title" class="visually-hidden" tabindex="-1">${t.t("account.activity")}</h2>
        <div class="account-overview">
          <section class="card" id="signatures" aria-labelledby="signatures-title">
            <h3 id="signatures-title">${t.t("account.signatures")}</h3>
            <ul id="receipt-list" class="results hidden"></ul>
            <div class="actions" id="signatures-actions"></div>
          </section>
          <section class="card" id="petitions" aria-labelledby="petitions-title">
            <h3 id="petitions-title">${t.t("account.petitions")}</h3>
            <ul id="petition-list" class="results"></ul>
            <div class="actions">
              <a class="button secondary" href="/criar">${t.t("account.petitions.start")}</a>
            </div>
          </section>
        </div>
      </section>
      <section id="details" aria-labelledby="details-title">
        <h2 id="details-title" class="visually-hidden" tabindex="-1">${t.t("account.details")}</h2>
        <section class="card" id="saved" aria-labelledby="saved-title">
          <h3 id="saved-title">${t.t("account.saved")}</h3>
          <p class="sign-privacy">
            ${icon("lock")} ${t.t("account.saved.locked")}
            <a href="/termos">${t.t("petition.whatSiteSees")}</a>
          </p>
          <dl id="saved-summary" class="account-values"></dl>
          <div class="actions" id="saved-actions">
            <button type="button" class="secondary" id="saved-edit">${t.t("account.saved.add")}</button>
            <button type="button" class="secondary hidden" id="saved-delete">${t.t("account.saved.delete")}</button>
          </div>
          <div id="saved-form" class="hidden"></div>
        </section>
        <section class="card" id="perfil" aria-labelledby="profile-title">
          <h3 id="profile-title">${t.t("account.profile")}</h3>
          <div id="profile-view" class="account-values"></div>
          <div class="actions" id="profile-actions">
            <button type="button" class="secondary" id="profile-edit" disabled>${t.t("account.profile.create")}</button>
          </div>
          <form id="profile-form" class="hidden" novalidate>
            <label for="profile-handle">${t.t("account.profile.handle")}</label>
            <p class="hint" id="profile-handle-help">${t.t("account.profile.handle.help")}</p>
            <input
              id="profile-handle"
              aria-describedby="profile-handle-help"
              pattern="[a-z0-9\\-]{3,40}"
              maxlength="40"
            />
            <label for="profile-name">${t.t("account.profile.displayName")}</label>
            <input id="profile-name" required maxlength="80" />
            <label for="profile-contact">${t.t("account.profile.contact")}</label>
            <p class="hint" id="profile-contact-help">${t.t("account.profile.contact.help")}</p>
            <input id="profile-contact" maxlength="200" required aria-describedby="profile-contact-help" />
            <label for="profile-website">${t.t("account.profile.website")}</label
            ><input id="profile-website" type="url" maxlength="200" />
            <label for="profile-bio">${t.t("account.profile.bio")}</label
            ><textarea id="profile-bio" maxlength="1000" rows="3"></textarea>
            <div class="actions">
              <button type="submit">${t.t("account.profile.save")}</button
              ><button type="button" class="secondary" id="profile-cancel">${t.t("account.cancel")}</button
              ><button type="button" class="secondary" id="profile-delete">${t.t("account.profile.delete")}</button>
            </div>
          </form>
          ${extensions
            .filter((link) => localIdentityPath(link.href))
            .map(
              (link) =>
                html`<p>
                  <a href="${link.href}">${link.labelKey ? t.t(link.labelKey) : (link.label ?? link.href)}</a>
                </p>`,
            )}
        </section>
        <!-- Optional profile extensions render their own supporting controls here. -->
        <div data-identity-slot="account"></div>
      </section>
      <section id="security" aria-labelledby="security-title">
        <h2 id="security-title" class="visually-hidden" tabindex="-1">${t.t("account.security")}</h2>
        <section class="card" id="passkeys" aria-labelledby="passkeys-title">
          <h3 id="passkeys-title">${t.t("account.passkeys")}</h3>
          <ul id="passkey-list"></ul>
          <div class="actions">
            <button type="button" class="secondary" id="add-device">${t.t("account.passkeys.add")}</button>
          </div>
        </section>
        <section class="card" id="recovery" aria-labelledby="recovery-title">
          <h3 id="recovery-title">${t.t("account.recovery")}</h3>
          <div id="recovery-box" class="hidden">
            <p>${t.t("recovery.saveAccount")}</p>
            ${recoveryCode(t, "recovery-code")}
          </div>
          <div class="actions">
            <button type="button" class="secondary" id="new-recovery">${t.t("account.recovery.make")}</button>
          </div>
        </section>
        <div class="actions account-sync">
          <span id="backup-state"></span>
          <button type="button" class="secondary" id="backup-now">${t.t("account.backup.now")}</button>
        </div>
        <section class="card danger-zone" id="delete" aria-labelledby="delete-title">
          <h3 id="delete-title">${t.t("account.deleteAll")}</h3>
          <details>
            <summary>${t.t("account.deleteAll.open")}</summary>
            <p>${t.t("account.deleteAll.hint")}</p>
            <ul>
              <li>${t.t("account.delete.signer")}</li>
              <li>${t.t("account.delete.author")}</li>
            </ul>
            <div class="actions">
              <button type="button" class="secondary" id="delete-account">${t.t("account.deleteAll.confirm")}</button>
            </div>
          </details>
        </section>
      </section>
      <section id="admin" class="admin" hidden aria-labelledby="admin-title">
        <div id="admin-recovery-box" class="hidden">${recoveryCode(t, "admin-recovery-code")}</div>
      </section>
    </div>`;
}
