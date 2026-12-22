// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Split oversized tokens at Unicode code-point boundaries before ordinary word wrapping. */
function boundedWords(value: string, fits: (text: string) => boolean): string[] {
  const words: string[] = [];
  for (const word of value.trim().split(/\s+/).filter(Boolean)) {
    let part = "";
    for (const character of word) {
      if (part && !fits(part + character)) {
        words.push(part);
        part = "";
      }
      part += character;
    }
    if (part) words.push(part);
  }
  return words;
}

/** Breaks `value` into lines word by word, each as long as `fits` allows; a word too long alone is split. */
export function wrapWords(value: string, fits: (text: string) => boolean): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of boundedWords(value, fits)) {
    const next = line ? `${line} ${word}` : word;
    if (!fits(next) && line) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * A text (a title, a name, a reason) without emoji and with single spaces: the bundled font has no emoji, so the
 * drawn and printed assets leave them out.
 */
export function withoutEmoji(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}️?/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}
