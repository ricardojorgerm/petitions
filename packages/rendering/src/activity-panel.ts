// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public Activity panel (signatures, goals, updates and lifecycle changes) and the author's updates: the server
 * renders them so the editor bundle omits them.
 */
import { plural } from "@petitions/core/i18n";
import type { PublicUpdate, Translator } from "@petitions/core";
import { addDays } from "@petitions/core/dates";
import { publicUpdates } from "@petitions/core/petition-updates";
import { html, type SafeHtml } from "./safe-html.ts";
import { icon, type IconName } from "./icons.ts";
import type { PetitionViewModel } from "./petition-view.ts";

/** One row of the public activity feed. Every field comes from already published data. */
export type ActivityEntry =
  | { kind: "signed"; day: string; count: number }
  | { kind: "goal"; day: string; target: number }
  | {
      kind: "update";
      day: string;
      seq: number;
      type: PublicUpdate["type"];
      title: string;
      outcome: PublicUpdate["outcome"];
    }
  | { kind: "lifecycle"; day: string; change: string };

const FEED_ROWS = 12;
const FEED_EVENTS = 6;
/** Rows shown before the control for earlier activity; the rest wait behind it. */
const FEED_VISIBLE = 4;
const FEED_LIFECYCLE = ["publish", "extend", "reopen", "close", "recordDelivery"];
/**
 * Within one day, newest first: goals (crossed by that day's signatures), updates, other
 * lifecycle changes, the signatures, and last whatever opened signing that day.
 */
const FEED_OPENINGS = ["publish", "reopen"];
const feedRank = (entry: ActivityEntry) =>
  entry.kind === "lifecycle"
    ? FEED_OPENINGS.includes(entry.change)
      ? 4
      : 2
    : { goal: 0, update: 1, signed: 3 }[entry.kind];

/**
 * The activity feed for the 30-day window, newest first (`feedRank` orders within a day). A goal's day is derived from
 * the public per-day counts. Events always fit (up to six); one row per day with signatures fills the rest of the cap,
 * carrying that day's count.
 */
export function activityFeed(model: PetitionViewModel): { entries: ActivityEntry[]; signatures: number } {
  const days = [...(model.activity ?? [])].sort((a, b) => b.day.localeCompare(a.day));
  const from = model.currentDay ? addDays(model.currentDay, -29) : (days.at(-1)?.day ?? "");
  const events: ActivityEntry[] = [];
  let later = 0;
  for (const { day, count } of days) {
    const end = model.counts.received - later;
    for (const target of model.milestones)
      if (target > end - count && target <= end) events.push({ kind: "goal", day, target });
    later += count;
  }
  const history = (model.history ?? []).map((row, index) => ({ ...row, seq: row.seq ?? index + 1 }));
  for (const update of publicUpdates(history))
    if (update.day >= from)
      events.push({
        kind: "update",
        day: update.day,
        seq: update.seq,
        type: update.type,
        title: update.title,
        outcome: update.outcome,
      });
  const changes = history.filter((row) => FEED_LIFECYCLE.includes(row.kind));
  // Include dated lifecycle facts when a lightweight view omits its history rows.
  for (const [change, day] of [
    ["publish", model.publishedOn],
    ["close", model.closedOn],
    ["recordDelivery", model.deliveredOn],
  ] as const)
    if (day && !changes.some((row) => row.kind === change)) changes.push({ seq: 0, kind: change, day, content: "{}" });
  for (const row of changes) if (row.day >= from) events.push({ kind: "lifecycle", day: row.day, change: row.kind });
  const order = (a: ActivityEntry, b: ActivityEntry) => b.day.localeCompare(a.day) || feedRank(a) - feedRank(b);
  const shown = events.sort(order).slice(0, FEED_EVENTS);
  const signed: ActivityEntry[] = [];
  for (const { day, count } of days)
    if (count > 0 && shown.length + signed.length < FEED_ROWS) signed.push({ kind: "signed", day, count });
  return {
    entries: [...shown, ...signed].sort(order),
    signatures: days.reduce((sum, row) => sum + row.count, 0),
  };
}

/** How an author update is announced: wins are celebrated, a refusal is reported plainly. */
function updateIntro(item: Extract<ActivityEntry, { kind: "update" }>): { key: string; icon: IconName; win: boolean } {
  if (item.outcome === "won") return { key: "won", icon: "star", win: true };
  if (item.outcome === "partial") return { key: "partial", icon: "star", win: true };
  if (item.type === "response") return { key: "response", icon: "mail", win: false };
  return { key: "progress", icon: "megaphone", win: false };
}

/** A round axis maximum (1, 2 or 5 times a power of ten) at or above `value`, so ticks read 0 / 10 / 20. */
function niceCeiling(value: number): number {
  const power = 10 ** Math.floor(Math.log10(Math.max(1, value)));
  for (const step of [1, 2, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

/**
 * Signatures over the last 7 or 30 days as a step chart of the running total, from zero. Decorative: the
 * caption says the same in words, and a table view lists every day for anyone who cannot see it.
 */
function activityChart(t: Translator, model: PetitionViewModel, signatures: number, span: 7 | 30): SafeHtml | string {
  if (!model.currentDay || signatures === 0) return "";
  const perDay = new Map((model.activity ?? []).map(({ day, count }) => [day, count]));
  const first = addDays(model.currentDay, 1 - span);
  const active = [...perDay.entries()].filter(([day, count]) => count > 0 && day >= first);
  const selectedSignatures = active.reduce((sum, [, count]) => sum + count, 0);
  // Signatures on one or two days are said in a sentence, with no chart.
  if (active.length <= 2) {
    return html`<p class="activity-summary">
      ${active
        .sort(([left], [right]) => right.localeCompare(left))
        .map(([day, count]) =>
          plural(t, `petition.activity.${day === model.currentDay ? "oneDayToday" : "oneDay"}`, count, {
            day: t.day(day),
          }),
        )
        .join(" ")}
    </p>`;
  }
  const days = Array.from({ length: span }, (_, index) => addDays(first, index));
  const before = (model.activity ?? []).filter(({ day }) => day < first).reduce((sum, { count }) => sum + count, 0);
  const totals: number[] = [];
  let running = model.counts.received - signatures + before;
  for (const day of days) {
    running += perDay.get(day) ?? 0;
    totals.push(running);
  }
  const goalsInView = model.milestones.filter((goal) => goal > 0 && goal <= Math.max(totals.at(-1)!, 1) * 1.5);
  const top = niceCeiling(Math.max(totals.at(-1)!, ...goalsInView, 1));
  const width = 300 / span;
  const y = (value: number) => Math.round((1 - value / top) * 36 * 100) / 100 + 2;
  let line = `M0 ${y(totals[0]! - (perDay.get(first) ?? 0))}`;
  totals.forEach((value, index) => {
    line += ` H${round(index * width)} V${y(value)}`;
  });
  line += " H300";
  const ranges = ([7, 30] as const).map(
    (days) =>
      html`<a class="filter-chip" href="?dias=${days}#activity-title" ${days === span ? html`aria-current="page"` : ""}
        >${t.t(`petition.activity.range${days}`)}</a
      >`,
  );
  return html`<div class="chart-ranges" role="group" aria-label="${t.t("petition.activity.range")}">${ranges}</div>
    <figure class="activity-chart">
      <span class="chart-axis" aria-hidden="true"
        ><span>${t.number(top)}</span><span>${t.number(top / 2)}</span><span>0</span></span
      >
      <svg viewBox="0 0 300 40" preserveAspectRatio="none" aria-hidden="true">
        <path class="activity-chart-area" d="${line} V40 H0 Z"></path>
        <path class="activity-chart-line" d="${line}" pathLength="1"></path>
        ${goalsInView.map(
          (goal) =>
            html`<line class="chart-goal" x1="0" x2="300" y1="${String(y(goal))}" y2="${String(y(goal))}">
              <title>${t.t("petition.goal.label", { target: goal })}</title>
            </line>`,
        )}
        <line class="chart-today" x1="299.5" x2="299.5" y1="0" y2="40"></line>
        ${days.map(
          (day, index) =>
            html`<rect class="activity-chart-day" x="${round(index * width)}" y="0" width="${round(width)}" height="40">
              <title>${t.day(day)}: +${t.number(perDay.get(day) ?? 0)} (${t.number(totals[index]!)})</title>
            </rect>`,
        )}
      </svg>
      <span class="chart-dates" aria-hidden="true"
        ><span>${t.day(first)}</span><span>${t.t("petition.activity.today")}</span></span
      >
      <figcaption class="small muted">
        ${t.t(span === 7 ? "petition.activity.total7" : "petition.activity.total", { count: selectedSignatures })}
        ${
          goalsInView.length
            ? html`<span class="chart-legend"
                ><span class="chart-legend-goal" aria-hidden="true"></span>
                ${goalsInView.map((goal) => t.t("petition.goal.short", { target: goal })).join(" · ")}</span
              >`
            : ""
        }
      </figcaption>
    </figure>
    <details class="chart-table">
      <summary>${t.t("petition.activity.table")}</summary>
      <table>
        <thead>
          <tr>
            <th scope="col">${t.t("petition.activity.tableDay")}</th>
            <th scope="col">${t.t("petition.activity.tableNew")}</th>
            <th scope="col">${t.t("petition.activity.tableTotal")}</th>
          </tr>
        </thead>
        <tbody>
          ${days
            .map((day, index) => ({ day, count: perDay.get(day) ?? 0, total: totals[index]! }))
            .filter(({ count }) => count > 0)
            .reverse()
            .map(
              ({ day, count, total }) =>
                html`<tr>
                  <td><time datetime="${day}">${t.day(day)}</time></td>
                  <td>+${t.number(count)}</td>
                  <td>${t.number(total)}</td>
                </tr>`,
            )}
        </tbody>
      </table>
    </details>`;
}

const round = (value: number) => String(Math.round(value * 100) / 100);

export function activityPanel(t: Translator, model: PetitionViewModel, span: 7 | 30 = 30): SafeHtml | string {
  if (model.preview) return "";
  const { entries, signatures } = activityFeed(model);
  const label = (day: string) =>
    model.relativeDays !== false && model.currentDay
      ? day === model.currentDay
        ? t.t("petition.activity.today")
        : day === addDays(model.currentDay, -1)
          ? t.t("petition.activity.yesterday")
          : t.day(day)
      : t.day(day);
  const entry = (item: ActivityEntry) => {
    switch (item.kind) {
      case "signed":
        return html`<span class="activity-signed">${plural(t, "petition.received", item.count)}</span>`;
      case "goal":
        return html`<span class="activity-event activity-celebration"
          >${icon("flag")} ${plural(t, "petition.activity.goal", item.target, { target: item.target })}</span
        >`;
      case "update": {
        const intro = updateIntro(item);
        return html`<span class="${intro.win ? "activity-event activity-celebration" : "activity-event"}"
            >${icon(intro.icon)} ${t.t(`petition.activity.update.${intro.key}`)}</span
          >
          <a class="activity-event activity-update" href="#update-${item.seq}" lang="${model.document.locale}"
            >${item.outcome === "not-adopted" ? `${t.t("updates.outcome.not-adopted")}: ` : ""}${item.title}</a
          >`;
      }
      case "lifecycle":
        return html`<span class="activity-event"
            >${t.t(`petition.activity.${item.change}`, { recipient: model.document.recipient.name })}</span
          >${item.change === "recordDelivery" ? html` <span class="small muted">${t.t("updates.authorReported")}</span>` : ""}`;
    }
  };
  const row = (item: ActivityEntry) =>
    html`<li class="activity-entry">
      <span class="activity-what">${entry(item)}</span><time datetime="${item.day}">${label(item.day)}</time>
    </li>`;
  const visible = entries.slice(0, FEED_VISIBLE);
  const earlier = entries.slice(FEED_VISIBLE);
  return html`<section class="petition-activity" aria-labelledby="activity-title">
    <h2 id="activity-title">${t.t("petition.activity.title")}</h2>
    ${
      entries.length
        ? html`${activityChart(t, model, signatures, span)}
            <p class="small muted">${t.t("petition.activity.private")}</p>
            <ul class="activity-list" aria-label="${t.t("petition.activity.total", { count: signatures })}">
              ${visible.map(row)}
            </ul>
            ${
              earlier.length
                ? html`<details class="activity-earlier">
                    <summary>${t.t("petition.activity.more", { count: earlier.length })}</summary>
                    <ul class="activity-list">
                      ${earlier.map(row)}
                    </ul>
                  </details>`
                : ""
            }`
        : html`<p class="activity-empty muted">${t.t("petition.activity.empty")}</p>`
    }
  </section>`;
}

/** Public progress is separate from the text people signed. No external evidence is fetched. */
export function updatesView(t: Translator, model: PetitionViewModel): SafeHtml | string {
  const history = (model.history ?? []).map((row, index) => ({ ...row, seq: row.seq ?? index + 1 }));
  const updates = publicUpdates(history);
  if (!updates.length) return "";
  const renderUpdate = (update: (typeof updates)[number]) =>
    html`<article class="public-update" id="update-${update.seq}">
      <p class="small muted">
        <time datetime="${update.day}">${t.day(update.day)}</time> · ${t.t("updates.authorReported")}
      </p>
      <h3 lang="${model.document.locale}">${update.title}</h3>
      ${update.outcome ? html`<p class="update-outcome"><strong>${t.t(`updates.outcome.${update.outcome}`)}</strong></p>` : ""}
      <p class="update-body" lang="${model.document.locale}">${update.body}</p>
      ${update.evidenceUrl ? html`<p><a href="${update.evidenceUrl}" rel="nofollow noopener noreferrer" referrerpolicy="no-referrer">${t.t("updates.source")}</a></p>` : ""}
      <p class="small update-share-actions">
        <button
          type="button"
          class="secondary update-share hidden"
          aria-label="${t.t("share.newsLabel", { title: update.title })}"
          data-update-title="${update.title}"
          data-update-fragment="update-${update.seq}"
        >
          ${icon("share")} ${t.t("share.action")}
        </button>
        <button
          type="button"
          class="link update-copy hidden"
          aria-label="${t.t("share.newsCopyLabel", { title: update.title })}"
        >
          ${t.t("share.copy")}
        </button>
      </p>
      <textarea class="update-share-message" rows="3" readonly hidden aria-label="${t.t("share.message")}"></textarea>
      <p class="update-share-status small" role="status" aria-live="polite"></p>
    </article>`;
  return html`<section class="petition-updates" aria-labelledby="updates-title">
    <h2 id="updates-title">${t.t("updates.title")}</h2>
    ${updates[0] ? renderUpdate(updates[0]) : ""}
    ${
      updates.length > 1
        ? html`<details class="older-updates">
            <summary>${t.t("updates.older", { count: updates.length - 1 })}</summary>
            ${updates.slice(1).map(renderUpdate)}
          </details>`
        : ""
    }
  </section>`;
}
