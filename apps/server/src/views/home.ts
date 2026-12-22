// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Explore: a GET search form and filter, order and page links (no JavaScript needed). */
import {
  exploreParamValue,
  exploreSearch,
  type Day,
  type ExploreOrder,
  type ExploreParams,
  type ExploreStatus,
  type PetitionSummary,
  type SiteConfig,
  type Translator,
} from "@petitions/core";
import { countsClock, html, icon, type SafeHtml } from "@petitions/rendering";
import { petitionCard } from "./petition-card.ts";
import { iconText, type IconTexts } from "./text-icon.ts";

type ExploreLayout = SiteConfig["site"]["exploreLayout"];
interface ExploreResults {
  params: ExploreParams;
  total: number;
  pageSize: number;
  rows: readonly PetitionSummary[];
  today: Day;
  /** The day of the momentum snapshot in use, if any. */
  snapshotDay: Day | null;
  delayed?: boolean;
  slotMinutes?: number;
  asOf?: string;
  /** Headline figures over every public petition. */
  stats?: { open: number; signatures: number; delivered: number };
}

const STATUSES: ExploreStatus[] = ["open", "finished", "all"];
const ORDERS: ExploreOrder[] = ["momentum", "newest", "received", "closing", "title"];

/** The site's figures as one quiet line; a figure of zero says nothing and is left out. */
function statLine(t: Translator, stats: ExploreResults["stats"]): SafeHtml | string {
  if (!stats) return "";
  const parts = (
    [
      ["open", stats.open],
      ["signatures", stats.signatures],
      ["delivered", stats.delivered],
    ] as const
  )
    .filter(([, value]) => value > 0)
    .map(([key, value]) => t.t(`home.stat.${key}${value === 1 ? ".one" : ""}`, { count: value }));
  return parts.length ? html`<p class="stat-line">${parts.join(" · ")}</p>` : "";
}

export function homeView(
  t: Translator,
  results: ExploreResults,
  layout: ExploreLayout = "list",
  texts?: IconTexts,
): SafeHtml {
  const { params, total, pageSize, rows, today, snapshotDay } = results;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const filtered = params.text !== "" || params.status !== "open";
  // The default view leads with the petition gaining most momentum, given more room, above the others.
  const featured = !filtered && params.order === "momentum" && params.page === 1 && rows.length >= 2;
  const heading = params.text
    ? t.t("home.resultsFor", { query: params.text })
    : t.t(`explore.heading.${params.status}`);
  // The page and list headings are there for screen readers: the tabs and the petitions say it on screen.
  // A search keeps its heading visible, so the words searched for and the number found stay in view.
  return html`<section class="explore-tools" aria-labelledby="explore-title">
      <h1 id="explore-title" class="visually-hidden">${t.t("explore.title")}</h1>
      <div class="explore-controls">
        <p class="explore-tagline">${iconText(t, "site.tagline", texts)}</p>
        <form class="search explore" role="search" action="/" method="get">
          <div class="explore-query">
            <label class="visually-hidden" for="q">${t.t("home.searchLabel")}</label>
            <span class="explore-field">
              <input
                id="q"
                name="q"
                type="search"
                value="${params.text}"
                placeholder="${t.t("home.searchPlaceholder")}"
                autocomplete="off"
              />
              <!-- Clearing a shown search resets the page, as the clear button under the results does. -->
              ${params.text ? html`<a class="explore-clear" href="/" aria-label="${t.t("explore.clear")}" title="${t.t("explore.clear")}">${icon("close")}</a>` : ""}
            </span>
            <button type="submit" class="secondary">${t.t("home.searchButton")}</button>
          </div>
          ${params.status !== "open" ? html`<input type="hidden" name="estado" value="${exploreParamValue("status", params.status)}" />` : ""}
          ${params.order !== "momentum" ? html`<input type="hidden" name="ordem" value="${exploreParamValue("order", params.order)}" />` : ""}
        </form>
      </div>
    </section>
    <div class="explore-results-header">
      <h2 class="${params.text ? "explore-results-heading" : "explore-results-heading visually-hidden"}">
        ${heading}${rows.length ? html` <span class="explore-total">${t.number(total)}</span>` : ""}
      </h2>
      <div class="filter-row">
        <nav class="filter-tabs" aria-label="${t.t("explore.show")}">
          ${STATUSES.map(
            (status) =>
              html`<a
                class="filter-tab"
                href="/${exploreSearch({ ...params, status }, 1)}"
                ${status === params.status ? html`aria-current="page"` : ""}
                >${t.t(`explore.status.${status}`)}</a
              >`,
          )}
        </nav>
        <!-- The order as a small menu of links: one control, no script. -->
        <details class="sort-menu">
          <summary>
            <span class="sort-label">${t.t("explore.order")}<span class="visually-hidden">:</span></span>
            <span class="sort-choice">${t.t(`explore.order.${params.order}`)}</span>
          </summary>
          <nav aria-label="${t.t("explore.order")}">
            <ul>
              ${ORDERS.map(
                (order) =>
                  html`<li>
                    <a
                      href="/${exploreSearch({ ...params, order }, 1)}"
                      ${order === params.order ? html`aria-current="page"` : ""}
                      >${t.t(`explore.order.${order}`)}</a
                    >
                  </li>`,
              )}
            </ul>
          </nav>
        </details>
      </div>
    </div>
    ${results.delayed ? html`<p class="small muted">${t.t("petition.updatesDelayed")}</p>` : ""}
    ${
      rows.length === 0
        ? html`<div class="empty-state">
            <p>
              ${params.text ? t.t("explore.empty.search", { query: params.text }) : t.t(`explore.empty.${params.status}`)}
            </p>
            <p class="actions">
              ${filtered ? html`<a class="button secondary" href="/">${t.t("explore.clear")}</a>` : ""}
              <a class="button" href="/criar">${t.t("home.start")}</a>
            </p>
          </div>`
        : html`<ul class="petition-cards${featured ? " with-featured" : ""}">
              ${rows.map((result, index) => petitionCard(t, result, today, index === 0 && featured, layout === "featured"))}
            </ul>
            ${
              pages > 1
                ? html`<nav class="pager" aria-label="${t.t("explore.pages")}">
                    ${
                      params.page > 1
                        ? html`<a href="/${exploreSearch(params, params.page - 1)}" rel="prev"
                            >${t.t("explore.previous")}</a
                          >`
                        : ""
                    }
                    <span>${t.t("explore.page", { page: params.page, pages })}</span>
                    ${
                      params.page < pages
                        ? html`<a href="/${exploreSearch(params, params.page + 1)}" rel="next"
                            >${t.t("explore.next")}</a
                          >`
                        : ""
                    }
                  </nav>`
                : ""
            }`
    }
    <div class="explore-footnote">
      ${statLine(t, results.stats)}
      <details class="explore-explainer small">
        <summary>${t.t("explore.momentum.how")}</summary>
        <p>${t.t("explore.selection.help")}</p>
        ${results.asOf ? html`<p class="explore-clock muted">${countsClock(t, results.asOf, results.slotMinutes)}</p>` : ""}
        ${
          params.order === "momentum" && snapshotDay && rows.length > 0
            ? html`<p class="explore-ranking muted">
                ${t.t(snapshotDay === today ? "explore.momentum.today" : "explore.momentum.from", { day: t.day(snapshotDay) })}
              </p>`
            : ""
        }
        <p>${t.t("explore.momentum.help")}</p>
      </details>
    </div>
    <p class="trust-line">${t.t("home.trust")} <a class="inline-target" href="/ajuda">${t.t("aside.more")}</a></p>`;
}
