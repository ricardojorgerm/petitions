// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Author text is plain text, from the frozen document already verified by signing. */
import type { PetitionDocument } from "@petitions/core";
import type { Translator } from "@petitions/core/i18n";
import { byId, element, show } from "../site/dom.ts";
export function showAuthorThanks(document: PetitionDocument, language: string, t: Translator): void {
  const translated = document.translations[language]?.thankYou;
  const message = translated || document.thankYou;
  if (!message) return;
  const box = byId("author-thanks");
  box.replaceChildren(
    element("h2", {}, t.t("thanks.author")),
    element("p", { lang: translated ? language : document.locale, class: "author-thanks-text" }, message),
  );
  if (!translated && language !== document.locale) box.append(element("p", { class: "small" }, t.t("thanks.fallback")));
  show(box);
}
