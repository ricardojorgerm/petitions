// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Live server-derived identity, deliberately outside the immutable petition document. */
import type { Translator } from "@petitions/core";
import { html, type SafeHtml } from "./safe-html.ts";
/** Identity text cannot imitate the site's verification indicators. Keep letters, accents and numbers. */
export function identityName(value: string): string {
  return (
    value
      // These ranges intentionally remove individual emoji components as well as complete symbols.
      .replace(
        // eslint-disable-next-line no-misleading-character-class
        /\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u200d\ufe0e\ufe0f\u20e3\u{1f3fb}-\u{1f3ff}\u2610-\u2612\u2713-\u2718]/gu,
        "",
      )
      .replace(/\s+/g, " ")
      .trim()
  );
}
export interface AuthorIdentity {
  name: string;
  presenter?: string;
  status: "verified" | "unverified";
  profilePath?: string;
  identifier?: { label: string; value: string };
  domain?: string;
  explanation?: string;
  contactPath?: string;
  /** The profile this identity belongs to: lets a page extension recognise the viewer's own profile. */
  handle?: string;
}

/** Only local navigation targets supplied by a resolver are rendered. */
export function localIdentityPath(path?: string): string | undefined {
  return path &&
    /^\/(?!\/)/.test(path) &&
    !/[\\\s]/.test(path) &&
    !Array.from(path).some((character) => character.charCodeAt(0) < 32)
    ? path
    : undefined;
}

export function authorIdentityView(t: Translator, identity: AuthorIdentity): SafeHtml {
  const profile = localIdentityPath(identity.profilePath);
  const contact = localIdentityPath(identity.contactPath);
  return html`<div
    class="author-identity"
    data-verification="${identity.status}"
    ${identity.handle ? html`data-profile-handle="${identity.handle}"` : ""}
  >
    <div class="author-identity-heading">
      <p class="author-name">
        ${profile ? html`<a href="${profile}">${identityName(identity.name)}</a>` : identityName(identity.name)}
      </p>
      <span class="author-status" data-identity-action
        >${t.t(identity.status === "verified" ? "author.verified" : "author.unverified")}</span
      >
    </div>
    ${identity.status === "verified" ? "" : html`<p class="author-status-help small muted">${t.t("author.unverified.help")}</p>`}
    ${
      identity.status === "verified"
        ? html` ${identity.identifier ? html`<p>${identity.identifier.label}: <strong>${identity.identifier.value}</strong></p>` : ""}
          ${identity.domain ? html`<p class="author-domain">${identity.domain}</p>` : ""}
          ${identity.explanation ? html`<p class="small">${identity.explanation}</p>` : ""}`
        : ""
    }
    ${identity.presenter ? html`<p class="author-presenter">${t.t("author.presentedBy", { name: identityName(identity.presenter) })}</p>` : ""}
    ${contact ? html`<p><a class="author-profile-link" href="${contact}">${t.t("petition.authorContact")}</a></p>` : ""}
  </div>`;
}
