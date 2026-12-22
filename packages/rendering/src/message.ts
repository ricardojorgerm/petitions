// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import type { Translator } from "@petitions/core/i18n";
import { fitTitle } from "./title-fit.ts";

/** Longest title the message carries whole; a longer one is cut at a word and marked with "…". */
export const MESSAGE_TITLE_MAX = 80;

export const fitShareMessageTitle = (title: string): string => fitTitle(title, MESSAGE_TITLE_MAX);

/**
 * The ready-to-send message: what to do, the title, the count (with what is left to the goal), and the
 * address on its own line. Zero signatures says no count at all.
 */
export function shareMessage(
  t: Translator,
  input: {
    lead: string;
    title: string;
    url: string;
    received?: number | undefined;
    goal?: number | undefined;
    /** When the petition closes, if within a week. */
    urgency?: string | undefined;
  },
): string {
  const { received, goal } = input;
  let count = "";
  if (received) {
    count =
      goal && goal > 0
        ? t.t("share.count.goal", { count: received, goal })
        : t.t(received === 1 ? "share.count.one" : "share.count", { count: received });
    const left = goal ? goal - received : 0;
    if (left > 0) count += t.t(left === 1 ? "share.remaining.one" : "share.remaining", { count: left });
  }
  const urgency = input.urgency ? ` ${input.urgency}.` : "";
  return `${input.lead} ${fitShareMessageTitle(input.title)}${count ? ` — ${count}.` : ""}${urgency}\n${input.url}\n`;
}
