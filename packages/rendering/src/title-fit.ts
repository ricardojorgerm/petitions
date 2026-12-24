// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * One rule for every place a petition title must be shortened (link card, og:title, image alt text, share
 * message): the whole title when it fits; else cut at the last clause break (comma, semicolon, colon, dash)
 * before the limit; else at the last word, never ending on a short linking word ("de", "já", "the"…).
 */
import { withoutEmoji } from "./text-wrap.ts";

/** Short words a cut must not end on (Portuguese and English). */
export const WEAK_ENDINGS: ReadonlySet<string> = new Set(
  "a ao aos as à às com da das de do dos e em já na nas no nos o os ou para pela pelo por que se sem um uma neste nesta nestes nestas este esta and at by for from in of on or the to with".split(
    " ",
  ),
);

/** `text` without the spaces and punctuation at its end. */
const trimmed = (text: string): string => /^.*[^\s,.;:–—-]/s.exec(text)?.[0] ?? "";

/** Drops trailing linking words and punctuation from a cut. */
export function trimWeakEnding(text: string): string {
  const words = trimmed(text).split(" ");
  while (words.length > 1 && WEAK_ENDINGS.has(trimmed(words.at(-1)!.toLowerCase()))) words.pop();
  return trimmed(words.join(" "));
}

/**
 * The title in at most `max` characters (the "…" included). With `ellipsis` false (og:title), a cut ends at
 * the clause or word with no mark: the rest of the sentence goes to the description.
 */
export function fitTitle(title: string, max: number, ellipsis = true): string {
  const mark = ellipsis ? "…" : "";
  const clean = withoutEmoji(title);
  if (Array.from(clean).length <= max) return clean;
  const room = Array.from(clean)
    .slice(0, max - 1)
    .join("");
  // A clause break in the second half of the room reads as a whole thought.
  const clause = Math.max(...[",", ";", ":", " –", " —", " -"].map((mark) => room.lastIndexOf(mark)));
  if (clause >= max / 2) return `${trimWeakEnding(room.slice(0, clause))}${mark}`;
  const space = room.lastIndexOf(" ");
  return `${trimWeakEnding(space > 0 ? room.slice(0, space) : room)}${mark}`;
}
