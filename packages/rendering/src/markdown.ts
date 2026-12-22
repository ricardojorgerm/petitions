// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The Markdown subset allowed in petition sections: paragraphs, line breaks, "- " lists, emphasis, strong and http(s)
 * links. Input is escaped first and nothing else produces markup.
 */
import { escapeHtml } from "./safe-html.ts";

/** Emphasis comes first; a link whose address it reached into (asterisks in it) stays text, never markup in an href. */
function inline(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"<]+)\)/g, '<a href="$2" rel="nofollow noopener noreferrer">$1</a>');
}

export function markdown(source: string): string {
  const blocks = source
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n{2,}/);
  return blocks
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");
      if (lines.every((line) => /^\s*[-*] /.test(line))) {
        return `<ul>${lines.map((line) => `<li>${inline(line.replace(/^\s*[-*] /, ""))}</li>`).join("")}</ul>`;
      }
      return `<p>${lines.map(inline).join("<br>")}</p>`;
    })
    .join("\n");
}
