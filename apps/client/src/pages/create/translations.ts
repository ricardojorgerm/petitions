// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Translations of the petition text, and a thank-you message per translated language. */
import { languageName, TRANSLATION_LANGUAGES } from "@petitions/core/i18n";
import { byId, element } from "../../lib/site/dom.ts";
import { type PetitionText, value, sections, t, editor } from "./context.ts";
import { collectDraftFromForm, structural } from "./draft-form.ts";

/** One optional thank-you field per translated language, keeping what the author already typed. */
export function renderThanksTranslations(values: Record<string, string> = {}): void {
  const box = byId("thank-you-translations");
  const typed = Object.fromEntries(
    [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((area) => [area.dataset["language"]!, area.value]),
  );
  const languages = [...document.querySelectorAll<HTMLElement>("#translations [data-language]")].map(
    (row) => row.dataset["language"]!,
  );
  box.replaceChildren(
    ...languages.map((language) => {
      const id = `thank-you-${language}`;
      return element(
        "div",
        {},
        element(
          "label",
          { for: id },
          t.t("create.thankYou.translation", { language: languageName(language, t.locale) }),
        ),
        element(
          "textarea",
          { id, rows: "3", maxlength: "1000", "data-language": language },
          values[language] ?? typed[language] ?? "",
        ),
      );
    }),
  );
}
export function addTranslation(language: string, text?: PetitionText): void {
  const row = element("fieldset", { "data-language": language });
  row.append(
    element("legend", {}, languageName(language, t.locale)),
    element(
      "label",
      {},
      t.t("create.field.title"),
      element("input", {
        class: "translation-title",
        value: text?.title ?? "",
        required: "",
        minlength: "5",
        maxlength: "200",
      }),
    ),
    element(
      "label",
      {},
      t.t("create.field.summary"),
      element("textarea", { class: "translation-summary", required: "", maxlength: "1000" }, text?.summary ?? ""),
    ),
  );
  for (const section of sections()) {
    const old = text?.sections.find((p) => p.id === section.dataset["id"]);
    row.append(
      element(
        "div",
        { "data-section": section.dataset["id"]! },
        element(
          "label",
          {},
          t.t("create.section.title"),
          element("input", { required: "", maxlength: "200", value: old?.title ?? "" }),
        ),
        element("label", {}, t.t("create.section.body"), element("textarea", { maxlength: "20000" }, old?.body ?? "")),
      ),
    );
  }
  const remove = element("button", { type: "button", class: "secondary" }, t.t("create.translation.remove"));
  remove.addEventListener("click", () =>
    structural(() => {
      row.remove();
      refreshTranslationLanguages();
      renderThanksTranslations();
    }, "create.removed.translation"),
  );
  row.append(remove);
  byId("translations").append(row);
  refreshTranslationLanguages();
  renderThanksTranslations(text?.thankYou === undefined ? {} : { [language]: text.thankYou });
}
/** The site's languages first, then the other listed ones; the reference and added languages are left out. */
export function refreshTranslationLanguages(): void {
  const select = byId<HTMLSelectElement>("translation-language");
  const previous = select.value;
  const site = [...byId<HTMLSelectElement>("locale").options].map((option) => option.value);
  const taken = new Set([
    value("locale"),
    ...[...document.querySelectorAll<HTMLElement>("#translations [data-language]")].map(
      (row) => row.dataset["language"]!,
    ),
  ]);
  const group = (label: string, languages: readonly string[]) => {
    const options = languages
      .filter((language) => !taken.has(language))
      .map((language) => ({ language, name: languageName(language, t.locale) }))
      .sort((a, b) => a.name.localeCompare(b.name, t.locale))
      .map(({ language, name }) => element("option", { value: language }, name));
    return options.length ? [element("optgroup", { label }, ...options)] : [];
  };
  select.replaceChildren(
    ...group(t.t("create.translation.siteLanguages"), site),
    ...group(
      t.t("create.translation.otherLanguages"),
      TRANSLATION_LANGUAGES.filter((language) => !site.includes(language)),
    ),
  );
  if (previous && !taken.has(previous)) select.value = previous;
  select.disabled = byId<HTMLButtonElement>("add-translation").disabled = !select.options.length;
}
export function syncTranslations(): void {
  if (!editor.draft) return;
  const translations = collectDraftFromForm().translations ?? {};
  byId("translations").replaceChildren();
  for (const [l, text] of Object.entries(translations)) addTranslation(l, text);
  refreshTranslationLanguages();
}
