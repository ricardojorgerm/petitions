// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The public petition page body: the server and the draft preview render it from this same code. */
import type { PetitionDocument, PetitionState, Translator } from "@petitions/core";
import { parseChangeObject } from "@petitions/core/change-content";
import { addDays, daysBetween } from "@petitions/core/dates";
import { goals } from "@petitions/core/goals";
import { languageName, plural } from "@petitions/core/i18n";
import { MODERATION_ACTIONS } from "@petitions/core/visibility";
import { closesText } from "./closing.ts";
import { html, raw, type SafeHtml } from "./safe-html.ts";
import { markdown } from "./markdown.ts";
import { icon } from "./icons.ts";
import { meter } from "./meter.ts";
import { signatureSparkline } from "./signature-sparkline.ts";

import { authorIdentityView, identityName, type AuthorIdentity } from "./author-identity.ts";

export interface PetitionViewModel {
  document: PetitionDocument;
  slug: string;
  versionHashHex: string;
  state: PetitionState;
  publishedOn: string | null;
  closesOn: string;
  closedOn: string | null;
  deliveredOn: string | null;
  adhesionEndsOn: string | null;
  signable: boolean;
  /** Public, but the site stopped new signatures. */
  signaturesBlocked?: boolean;
  /** `asOf`: the start of the current slot, when the counts last moved. */
  counts: {
    received: number;
    downloads: number;
    delayed?: boolean;
    slotMinutes?: number;
    asOf?: string;
  };
  reviewed: { count: number; day?: string } | null;
  milestones: readonly number[];
  author: {
    identity?: AuthorIdentity | undefined;
    displayName: string | null;
    handle: string | null;
    accountId: string;
  };
  activity?: readonly { day: string; count: number }[];
  today?: number;
  currentDay?: string;
  relativeDays?: boolean;
  preview: boolean;
  textLocale?: string;
  /** The website languages the operator enabled; lets the page leave language choice to the site switch. */
  siteLocales?: readonly string[];
  history?: { seq?: number; day: string; kind: string; content: string }[];
}

/**
 * Show the next goal and celebrate the latest goal passed with a note below the bar.
 * All configured targets remain in the author's settings.
 */
export function milestoneBar(milestones: readonly number[], received: number, t: Translator): SafeHtml | false {
  const { next, previous } = goals(milestones, received);
  if (next === undefined && previous.length === 0) return false;
  const passed = previous.at(-1);
  if (next === undefined)
    return html`<div class="milestones">
      ${meter(received, received, {})}
      <p class="goal-reached">${icon("star")} ${t.t("petition.goal.allMet", { target: passed! })}</p>
    </div>`;
  return html`<div class="milestones">
    ${meter(received, next, { ticks: passed ? [passed] : [], labelledBy: "goal-next" })}
    ${passed ? html`<p class="goal-passed">${icon("star")} ${t.t("home.goalPassed", { goal: t.number(passed) })}</p>` : ""}
    <p class="goal-next ${received ? "" : "visually-hidden"}" id="goal-next">
      ${
        // With no signatures yet, the count above already says it all: this only names the bar.
        received === 0
          ? t.t("petition.ofGoalLine", { received: 0, target: next })
          : plural(t, "petition.goal.next", next - received, { received, target: next, remaining: next - received })
      }
    </p>
  </div>`;
}

/**
 * The count, once and large: with a goal, "19 of 25 signatures"; without one, "19 signatures received".
 * The figure is its own element so the page script can count up to it when it comes into view.
 */
function countBlock(milestones: readonly number[], received: number, t: Translator, receivedText: string): SafeHtml {
  const { next } = goals(milestones, received);
  if (next === undefined) return html`<p class="signature-count">${receivedText}</p>`;
  return html`<p class="signature-count">
    <strong class="count-figure" data-count="${String(received)}">${t.number(received)}</strong>
    <span class="count-of">${t.t("petition.ofGoal", { target: next })}</span>
  </p>`;
}

/** The petition's recent pulse, beside the count: signatures in the last seven days (days only, no times). */
function pulse(model: PetitionViewModel, t: Translator): SafeHtml | string {
  if (model.preview || model.relativeDays === false || !model.currentDay || model.counts.delayed) return "";
  const from = addDays(model.currentDay, -6);
  const week = (model.activity ?? []).filter(({ day }) => day >= from).reduce((sum, { count }) => sum + count, 0);
  const today = model.today ?? 0;
  // One supporting line under the count: today's gain and the week's, joined.
  const parts = [
    today > 0 ? t.t("petition.momentum.today", { count: today }) : "",
    week > today ? plural(t, "petition.pulse", week) : "",
  ].filter(Boolean);
  return parts.length ? html`<p class="momentum">${icon("trending")} ${parts.join(" · ")}</p>` : "";
}

/** A change-history line; moderation entries name the action and its public category. */
function historyLabel(t: Translator, entry: { kind: string; content: string }): string {
  if (entry.kind !== "moderation") return t.t(`history.${entry.kind}`);
  const { action, category, automated } = parseChangeObject(entry.content) ?? {};
  if (typeof action !== "string" || !(MODERATION_ACTIONS as readonly string[]).includes(action))
    return t.t("history.moderation.unknown");
  const label = t.t(
    automated === true && action === "unpublish"
      ? "history.moderation.unpublishAutomated"
      : `history.moderation.${action}`,
  );
  return typeof category === "string" ? `${label} (${t.t(`moderation.category.${category}`)})` : label;
}

function shortCode(hex: string): string {
  return `${hex.slice(0, 4)}…${hex.slice(-3)}`;
}

/** When the counts last moved: the start of the current slot, in UTC. */
function countsUpdated(t: Translator, asOf: string): string {
  return t.t("petition.countsUpdated", { time: asOf.slice(11, 16) });
}

/** How often the counts move, then when they last did. */
export function countsClock(t: Translator, asOf: string, slotMinutes = 15): string {
  return `${plural(t, "petition.countsAsOf", slotMinutes, { minutes: slotMinutes })} · ${countsUpdated(t, asOf)}`;
}

/** "To:" and who receives the petition, on its page and over its signing form. */
export function addressedTo(t: Translator, document: PetitionDocument): SafeHtml {
  return html`<span class="muted">${t.t("petition.addressedTo")}</span> <strong>${document.recipient.name}</strong>`;
}

/**
 * `published` renders what only a published petition has: its Activity panel and the author's updates. The server
 * passes it; the editor's preview does not, which keeps both out of the editor bundle.
 */
export function petitionView(
  t: Translator,
  model: PetitionViewModel,
  published: () => SafeHtml | string = () => "",
  sharing: SafeHtml | string = "",
  tour: SafeHtml | string = "",
): SafeHtml {
  const document = model.document;
  const chosen = model.textLocale ?? t.locale;
  const language = document.translations[chosen] ? chosen : document.locale;
  const text = document.translations[language] ?? document;
  const textLanguages = [document.locale, ...Object.keys(document.translations)];
  // When every text language is also a website language, the site switch is the one language choice.
  const siteChoosesText = model.siteLocales !== undefined && textLanguages.every((l) => model.siteLocales?.includes(l));
  const noTextInSiteLanguage = !textLanguages.includes(t.locale);
  const { received, downloads } = model.counts;
  const receivedText = plural(t, "petition.received", received);
  const endedOn = model.state === "open" ? null : model.closedOn;
  const endDay = endedOn ?? model.closesOn;
  const daysLeft = model.currentDay ? daysBetween(model.currentDay, model.closesOn) : -1;
  const counting =
    !model.preview && model.state === "open" && model.signable && model.relativeDays !== false && daysLeft >= 0;
  // Within a week the closing day is news and sits by the count; otherwise the days left go with the dates.
  const closing =
    counting && daysLeft <= 7 ? html`<p class="small deadline">${icon("clock")} ${closesText(t, daysLeft)}</p>` : "";
  const remaining =
    counting && daysLeft > 7
      ? html`<p class="small muted days-left">${icon("clock")} ${t.t("home.daysLeft", { days: daysLeft })}</p>`
      : "";
  const interval = html`<p class="petition-dates small">
    ${
      model.publishedOn
        ? html`<span
              ><strong>${t.t("petition.startDate")}</strong>
              <time datetime="${model.publishedOn}">${t.day(model.publishedOn)}</time></span
            ><span aria-hidden="true"> · </span>`
        : ""
    }
    <span
      ><strong>${t.t(endedOn ? "petition.endedDate" : "petition.endDate")}</strong>
      <time datetime="${endDay}">${t.day(endDay)}</time></span
    >
  </p>`;
  const signAction = model.signable
    ? html`<a class="button" href="/${model.slug}/assinar?text=${language}#v=${model.versionHashHex}"
        >${icon("pen")} ${t.t("petition.sign")}</a
      >`
    : model.signaturesBlocked
      ? html`<p class="notice warn">${t.t("moderation.blocked")}</p>`
      : html`<p class="muted">${t.t("petition.notSignable")}</p>`;
  const personName = identityName(document.authorDetails.name);
  const publicName = personName;
  const displayIdentity: AuthorIdentity =
    model.author.identity?.status === "verified"
      ? model.author.identity
      : {
          ...model.author.identity,
          name: personName || t.t("petition.authorAnonymous", { id: model.author.accountId.slice(0, 8) }),
          status: "unverified",
          ...(model.author.handle ? { handle: model.author.handle } : {}),
        };
  const verified = displayIdentity.status === "verified";
  const authorPath = `/${model.slug}/autor`;
  const authorName = publicName
    ? html`<strong>${publicName}</strong>`
    : html`<span class="code">${t.t("petition.authorAnonymous", { id: model.author.accountId.slice(0, 8) })}</span>`;

  return html`<article class="petition" data-version-hash="${model.versionHashHex}">
    ${
      model.preview
        ? html`<p class="preview-banner">${t.t("petition.preview")}</p>`
        : html`<nav class="back-link breadcrumb" aria-label="${t.t("petition.breadcrumb")}">
            <a href="/">${icon("arrowLeft")} ${t.t("nav.explore")}</a>
            <span class="crumb-separator" aria-hidden="true">/</span>
            <span class="crumb-current" aria-current="page" lang="${language}">${text.title}</span>
          </nav>`
    }
    <header class="petition-heading">
      ${
        textLanguages.length > 1 && !siteChoosesText
          ? html`<nav class="petition-languages" aria-label="${t.t("petition.language")}" lang="${t.locale}">
              <span class="petition-languages-label" aria-hidden="true">${t.t("petition.language.available")}</span>
              ${textLanguages.map((l) => html`<a href="?lang=${encodeURIComponent(t.locale)}&amp;text=${encodeURIComponent(l)}" lang="${l}" hreflang="${l}" aria-current="${l === language ? "true" : "false"}">${languageName(l, t.locale)}</a>`)}
            </nav>`
          : ""
      }
      <h1 lang="${language}">${text.title}</h1>
      <div class="petition-facts">
        <p class="fact">${addressedTo(t, document)}</p>
      </div>
      ${
        noTextInSiteLanguage
          ? html`<p class="notice petition-text-notice" lang="${t.locale}">
              ${icon("info")}
              ${t.t("petition.language.unavailable", { site: languageName(t.locale, t.locale), language: languageName(language, t.locale) })}
            </p>`
          : ""
      }
    </header>
    <div class="petition-summary">
      <p lang="${language}">${text.summary}</p>
      <div class="petition-facts">
        <p class="fact">
          <span class="muted">${t.t("petition.createdBy")}</span>
          <span
            ><strong>${identityName(displayIdentity.name)}</strong>
            ${verified ? html`<span class="badge badge-verified">${icon("check")} ${t.t("author.verified")}</span>` : ""}</span
          >
        </p>
        ${verified ? "" : html`<p class="small muted">${icon("info")} ${t.t("author.unverified.help")}</p>`}
      </div>
    </div>
    <aside class="petition-sidebar">
      <section class="petition-info" aria-label="${t.t("petition.support")}">
        <div class="support-count">
          ${countBlock(model.milestones, received, t, receivedText)} ${pulse(model, t)} ${closing}
          ${milestoneBar(model.milestones, received, t)}
          ${model.counts.asOf ? html`<p class="count-clock small muted">${countsUpdated(t, model.counts.asOf)}</p>` : ""}
        </div>
        ${
          model.preview
            ? ""
            : html`<div class="petition-top-action">
                ${signAction}
                <button type="button" id="share-sidebar" class="secondary hidden">
                  ${icon("share")} ${t.t("share.spread")}
                </button>
                <p id="share-sidebar-status" class="small" role="status"></p>
              </div>`
        }
        ${signatureSparkline(model, t)}
        <div class="petition-when">
          ${remaining} ${interval}
          ${model.state === "adhesion" && model.adhesionEndsOn ? html`<p class="small">${t.t("petition.adhesionUntil", { day: t.day(model.adhesionEndsOn) })}</p>` : ""}
          ${model.counts.delayed ? html`<p class="small muted">${t.t("petition.updatesDelayed")}</p>` : ""}
          ${model.reviewed ? html`<p class="small">${t.t("petition.afterReview", { count: model.reviewed.count })} · <a href="#revisao">${t.t("petition.afterReview.how")}</a></p>` : ""}
        </div>
      </section>
      ${model.state !== "purged" && model.state !== "draft" ? html`<p class="withdraw-line small">${t.t("petition.alreadySigned")} <a class="withdraw-link inline-target" href="/${model.slug}/retirar">${t.t("petition.withdraw")}</a></p>` : ""}
      ${tour}
    </aside>
    <div class="petition-main">
      <section class="petition-text" aria-label="${t.t("petition.text")}" lang="${language}">
        ${language !== document.locale ? html`<p class="small muted">${t.t("create.translation", { language: languageName(document.locale, t.locale) })}</p>` : ""}
        ${text.sections.map(
          (section) =>
            html`<section>
              <h2>${section.title}</h2>
              ${raw(markdown(section.body))}
            </section>`,
        )}
      </section>
      ${published()} ${model.state === "purged" ? html`<p class="notice">${t.t("petition.purged")}</p>` : ""}
      <section class="petition-author" id="sobre-o-autor" aria-labelledby="about-author-title">
        <h2 id="about-author-title">${t.t("petition.aboutAuthor")}</h2>
        ${authorIdentityView(t, { ...displayIdentity, contactPath: authorPath, ...(verified && personName && identityName(displayIdentity.name) !== personName ? { presenter: personName } : {}) })}
        ${model.author.identity?.status !== "verified" && document.authorDetails.description ? html`<p>${document.authorDetails.description}</p>` : ""}
        <details class="author-responsibility">
          <summary>${t.t("petition.authorResponsibility")}</summary>
          <p>${t.t("petition.author")} ${authorName}</p>
          <p>
            ${model.preview ? t.t("create.undertaking.preview") : t.t("petition.undertaking", { day: t.day(model.publishedOn!) })}
            <a class="inline-target" href="/ajuda/compromisso?versao=${document.undertaking.version}"
              >${t.t("petition.undertaking.read")}</a
            >
          </p>
        </details>
      </section>
      <h2 class="more-title">${t.t("petition.moreInfo")}</h2>
      <div class="petition-more">
        ${
          sharing
            ? html`<details class="more-row petition-share-row">
                <summary><h3>${t.t("share.spread")}</h3></summary>
                ${sharing}
              </details>`
            : ""
        }
        <details class="more-row petition-actions">
          <summary><h3>${t.t("petition.yourData")}</h3></summary>
          <p>${t.t("petition.weAsk.why")}</p>
          <p class="sign-privacy">
            ${icon("lock")} ${t.t("petition.onlyAuthor")}
            <a href="/termos">${t.t("petition.whatSiteSees")}</a>
          </p>
          ${model.reviewed ? html`<p class="small" id="revisao">${model.reviewed.day ? html`${t.t("petition.reviewed.date", { day: t.day(model.reviewed.day) })} ` : ""}</p>` : ""}
        </details>
        <details class="more-row count-explainer">
          <summary><h3>${t.t("petition.whyReceived")}</h3></summary>
          <div id="received-explainer">
            <p>${t.t("petition.whyReceived.help")}</p>
            ${model.counts.asOf ? html`<p class="count-clock small muted">${countsClock(t, model.counts.asOf, model.counts.slotMinutes)}</p>` : ""}
            <a class="inline-target" href="/ajuda?sec=assinantes#received">${t.t("help.tasks")}</a>
          </div>
        </details>
        <details class="more-row" id="transparencia">
          <summary><h3>${t.t("petition.transparency")}</h3></summary>
          ${model.deliveredOn ? html`<p>${t.t("petition.deliveredOn", { day: t.day(model.deliveredOn) })}</p>` : ""}
          <p>${t.t("petition.downloads", { count: downloads })}</p>
          <p class="small">${t.t("petition.downloads.help")}</p>
          <p class="small muted">
            ${model.preview ? t.t("create.frozenInfo") : t.t("petition.frozen", { code: shortCode(model.versionHashHex) })}
          </p>
          ${
            model.history?.length
              ? html`<ul>
                  ${model.history.map((e) => html`<li>${t.day(e.day)} · ${historyLabel(t, e)}${["publish", "reopen", "extend"].includes(e.kind) ? html` · ${String(parseChangeObject(e.content)?.["closesOn"] ?? "")}` : ""}${e.kind === "goals-changed" ? html` · ${((parseChangeObject(e.content)?.["milestones"] as number[] | undefined) ?? []).join(", ")}` : ""}</li>`)}
                </ul>`
              : ""
          }
          <p><a class="inline-target" href="/registos">${t.t("petition.changes")}</a></p>
        </details>
      </div>
      ${
        model.preview
          ? ""
          : html`<p class="petition-report">
              <a class="inline-target" href="/denunciar?p=${model.slug}">${icon("flag")} ${t.t("petition.report")}</a>
            </p>`
      }
    </div>
    ${
      model.signable && !model.preview
        ? html`<div class="sign-bar">
            <a class="button" href="/${model.slug}/assinar?text=${language}#v=${model.versionHashHex}"
              >${icon("pen")} ${t.t("petition.signHeading")}</a
            >
          </div>`
        : ""
    }
  </article>`;
}
