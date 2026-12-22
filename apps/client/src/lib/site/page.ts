// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Page bootstrap: reads the JSON data block written by the server and
 * builds a translator from the strings it carries.
 */
import { createTranslator, type Translator } from "@petitions/core/i18n";
import type { BasePageData } from "@petitions/rendering";

export type { BasePageData };

let loaded: BasePageData | undefined;

/**
 * The page's data, for a module that needs one of its settings (the workers' files, the privacy window): set by
 * the bundle's first read, so no page has to hand those settings over.
 */
export const loadedPageData = (): BasePageData | undefined => loaded;

/** Reads the page's data block; `readPageData` also builds the translator. */
export function loadPageData<T extends BasePageData>(): T {
  loaded = JSON.parse(document.getElementById("page-data")?.textContent ?? "{}") as T;
  return loaded as T;
}

export function readPageData<T extends BasePageData>(): {
  data: T;
  t: Translator;
} {
  const data = loadPageData<T>();
  return { data, t: createTranslator(data.locale, data.messages) };
}
