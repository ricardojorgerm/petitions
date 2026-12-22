// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { html, type SafeHtml } from "./safe-html.ts";

/**
 * A message can put one short sentence on its own first line, followed by the rest: the first line is the
 * part to read first (a status notice's outcome, the one thing to do). `undefined` when it has no first line.
 */
export function splitLead(message: string): { lead: string; rest: string } | undefined {
  const end = message.indexOf("\n");
  return end > 0 ? { lead: message.slice(0, end), rest: message.slice(end + 1) } : undefined;
}

/** The same message as markup: the first line in bold, as `setStatusText` shows it in a notice. */
export function boldLead(message: string): SafeHtml {
  const split = splitLead(message);
  return split ? html`<strong>${split.lead}</strong> ${split.rest}` : html`${message}`;
}
