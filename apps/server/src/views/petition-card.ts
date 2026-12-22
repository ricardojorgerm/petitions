// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A petition in a listing: one entry whose whole area is its link. The featured entry, for the petition gaining
 * most momentum, has more room, the count against the next goal and how many arrived in the last 3 days.
 */
import {
  signingStanding,
  type Day,
  type PetitionSummary,
  type SigningStanding,
  type Translator,
} from "@petitions/core";
import { goals, type GoalProgress } from "@petitions/core/goals";
import { html, type SafeHtml, meter, closesText } from "@petitions/rendering";

/** One line on where the petition stands: blocked, finished, closing soon, or the day it closes. */
function petitionStatusLine(
  t: Translator,
  result: PetitionSummary,
  standing: SigningStanding,
  { next, previous }: GoalProgress,
): SafeHtml {
  const line = (text: string, tone = "") => html`<p class="${tone ? `card-when ${tone}` : "card-when"}">${text}</p>`;
  if (standing.kind === "blocked") return line(t.t("home.status.blocked"), "card-blocked");
  if (standing.kind === "over")
    return line(result.state === "open" ? t.t("home.status.finished") : t.t(`petition.state.${result.state}`));
  const when = standing.soon ? closesText(t, standing.daysLeft) : t.t("home.closesOn", { day: t.day(standing.endsOn) });
  const reached = next === undefined && previous.length > 0 ? `${t.t("home.status.goal")} · ` : "";
  // Within a week the deadline is the news: worded as days left and set in the warning colour.
  return line(`${reached}${when}`, standing.soon ? "card-urgent" : "");
}

export function petitionCard(
  t: Translator,
  result: PetitionSummary,
  today: Day,
  featured = false,
  compact = false,
): SafeHtml {
  const received = result.submissionCount;
  const progress = goals(result.milestones ?? [], received);
  const { next, previous } = progress;
  const standing = signingStanding(result, today);
  // Listed entries give the count alone; the featured one gives it against the next goal, as the petition does.
  const showGoalMeter = (featured || compact) && next !== undefined;
  const unit =
    featured && showGoalMeter
      ? t.t("petition.ofGoal", { target: next })
      : t.t(received === 1 ? "home.signatures.one" : "home.signatures");
  const lang = result.locale ? html`lang="${result.locale}"` : "";
  return html`<li class="${featured ? "petition-card petition-featured" : "petition-card"}">
    <div class="card-main">
      ${featured && compact ? html`<p class="card-kicker">${t.t("explore.featured")}</p>` : ""}
      <h3 ${lang}><a class="card-link" href="/${result.slug}">${result.title}</a></h3>
      <p class="result-summary" ${lang}>${result.summary}</p>
      ${petitionStatusLine(t, result, standing, progress)}
    </div>
    <div class="card-support">
      <p class="card-count"><strong>${t.number(received)}</strong> <span>${unit}</span></p>
      ${
        showGoalMeter
          ? meter(received, next, {
              ticks: previous,
              label: `${t.number(received)} ${unit}`,
            })
          : ""
      }
      ${
        featured && result.receivedRecently
          ? html`<p class="card-recent">${t.t("home.recent", { count: result.receivedRecently })}</p>`
          : ""
      }
      ${standing.kind === "open" ? html`<span class="card-sign" aria-hidden="true">${t.t("home.readAndSign")}</span>` : ""}
    </div>
  </li>`;
}
