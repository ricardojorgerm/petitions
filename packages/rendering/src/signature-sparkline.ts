// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Cumulative daily signatures, zoomed to the recent active period so a new petition reads as a ramp. */
import type { Translator } from "@petitions/core";
import { addDays, daysBetween } from "@petitions/core/dates";
import { html, type SafeHtml } from "./safe-html.ts";

interface SparklineModel {
  preview: boolean;
  currentDay?: string;
  counts: { received: number; delayed?: boolean };
  activity?: readonly { day: string; count: number }[];
}

export function signatureSparkline(model: SparklineModel, t: Translator): SafeHtml | string {
  if (model.preview || !model.currentDay || model.counts.delayed || !model.activity?.length) return "";
  const windowStart = addDays(model.currentDay, -29);
  const active = model.activity.filter(({ day, count }) => day >= windowStart && day <= model.currentDay! && count > 0);
  if (!active.length) return "";
  const earliest = active.reduce((first, { day }) => (day < first ? day : first), model.currentDay);
  const first = addDays(earliest, -1) < windowStart ? windowStart : addDays(earliest, -1);
  const span = daysBetween(first, model.currentDay) + 1;
  const perDay = new Map<string, number>();
  for (const { day, count } of active) perDay.set(day, (perDay.get(day) ?? 0) + count);
  const total = active.reduce((sum, { count }) => sum + count, 0);
  const round = (value: number) => String(Math.round(value * 100) / 100);
  const x = (index: number) => round(8 + ((index + 1) / span) * 292);
  const y = (value: number) => round(54 - (value / total) * 42);
  let running = 0;
  let line = "M8 54";
  for (let index = 0; index < span; index++) {
    running += perDay.get(addDays(first, index)) ?? 0;
    line += ` L${x(index)} ${y(running)}`;
  }
  const plateau = !perDay.get(model.currentDay);
  return html`<div class="sparkline-wrap small muted">
    <svg
      class="sparkline"
      viewBox="0 0 320 64"
      role="img"
      aria-label="${t.t("petition.activity.summary30", { count: total })}"
    >
      <defs>
        <marker
          id="sparkline-arrow"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="5"
          markerHeight="5"
          orient="auto-start-reverse"
        >
          <path d="M2 1 L8 5 L2 9" class="sparkline-arrow" />
        </marker>
      </defs>
      <path class="sparkline-area" d="${line} L300 58 L8 58 Z" />
      <path class="sparkline-line" d="${line}" marker-end="${plateau ? "none" : "url(#sparkline-arrow)"}" />
      ${plateau ? html`<path class="sparkline-tip" d="M300 12 L308 4" marker-end="url(#sparkline-arrow)" aria-hidden="true" />` : ""}
    </svg>
    <p class="sparkline-axis">
      <span>${first === windowStart ? t.t("petition.activity.range30") : t.day(first)}</span
      ><span>${t.t("petition.activity.today")}</span>
    </p>
  </div>`;
}
