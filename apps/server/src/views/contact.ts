// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { authorIdentityView, type AuthorIdentity, html, type SafeHtml } from "@petitions/rendering";
/** Public identity, with contact disclosed by an explicit same-origin form action. */
import type { Translator } from "@petitions/core";
import { formWorkFields } from "./form-work.ts";

/** Who an author is to visitors: the name and description their page shows. */
export type PublicIdentity = { name: string; description: string };

/** What the contact section holds: the form that reveals the contact, with its challenge, or the revealed contact. */
type ContactDisclosure = { revealPath: string; challenge: string } | { contact: string };

/** A contact as a link: a web address as it is, an email address as mailto. */
const contactHref = (contact: string) => (/^https?:\/\//.test(contact) ? contact : `mailto:${contact}`);

export function contactView(
  t: Translator,
  publicIdentity: PublicIdentity,
  identity: AuthorIdentity | undefined,
  disclosure: ContactDisclosure,
): SafeHtml {
  return html`<h1>${publicIdentity.name}</h1>
    ${authorIdentityView(t, identity ?? { name: publicIdentity.name, status: "unverified" })}
    ${publicIdentity.description ? html`<p>${publicIdentity.description}</p>` : ""}
    <h2>${t.t("contact.title")}</h2>
    <p>${t.t("contact.explain")}</p>
    ${"contact" in disclosure ? html`<p><a href="${contactHref(disclosure.contact)}" rel="nofollow noopener noreferrer">${t.t("contact.open")}: ${disclosure.contact}</a></p>` : html`<form method="post" action="${disclosure.revealPath}">${formWorkFields(t, disclosure.challenge)}<button type="submit" disabled>${t.t("contact.show")}</button></form>`}`;
}
