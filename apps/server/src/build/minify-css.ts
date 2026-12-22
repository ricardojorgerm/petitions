// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The stylesheet as served: comments and indentation dropped. Only whitespace that never carries meaning in
 * CSS goes (runs collapse to one space; none around braces and semicolons), so the rules are unchanged.
 * The source (static/style.css) keeps its comments for people; the build writes this form for measuring.
 */
export function minifyCss(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{};])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}
