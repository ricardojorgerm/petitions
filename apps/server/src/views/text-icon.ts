// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The site's small image inside a line of its own text, written `![name]` before a word. Only `iconText` shows it,
 * so only the messages it takes may hold one; everything else reads those messages without the mark.
 */
import type { Translator } from "@petitions/core";
import { html, type SafeHtml } from "@petitions/rendering";

/** The messages pages show only as content, through `iconText`. */
export const ICON_KEYS = ["site.tagline", "tour.welcome.lead", "tour.travels.site", "tour.charge.withdraw"] as const;
export type IconKey = (typeof ICON_KEYS)[number];
/** A language's messages that hold the image, as written, and the image. */
export interface IconTexts {
  marked: Partial<Record<IconKey, string>>;
  image: SafeHtml | "";
}

const MARK = /!\[[^\]\s]+\] ?/;

export const withoutIcons = (text: string): string => text.replace(new RegExp(MARK, "g"), "");

/** A message as page content: the image at each mark, kept on one line with the word before it and the word after. */
export function iconText(t: Translator, key: IconKey, texts?: IconTexts): SafeHtml | string {
  const marked = texts?.marked[key];
  if (!marked) return t.t(key);
  return html`${marked.split(new RegExp(`((?:\\S+ )?${MARK.source}\\S*)`)).map((piece, index) => {
    const [before, after] = piece.split(MARK);
    return index % 2 ? html`<span class="with-icon">${before}${texts.image}${after}</span>` : piece;
  })}`;
}
