// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The review, petitions and log tabs, each drawn from the administration API when the section opens. */
import { REPORT_STATUSES } from "@petitions/core/constants";
import { get } from "../../lib/site/api.ts";
import { beginLatestRequest, element } from "../../lib/site/dom.ts";
import { card, report, t, type ListItem, type ModuleList, type RecentPetition, type Report } from "./context.ts";
import { renderPetition, reportItem } from "./petition.ts";
import { petitionTable } from "./table.ts";
import { sections, tabs } from "./tabs.ts";

/** The reports in the state `filter` shows when each request starts: an action reloads what is chosen then. */
async function showReports(list: HTMLElement, filter: HTMLSelectElement): Promise<void> {
  const current = beginLatestRequest(list);
  const { reports } = await get<{ reports: Report[] }>(`/api/account/admin/reports?estado=${filter.value}`);
  if (!current()) return;
  list.replaceChildren(
    ...(reports.length
      ? reports.map((row) => reportItem(row, () => showReports(list, filter)))
      : [element("li", {}, t.t("admin.reports.none"))]),
  );
}

const petitionPanel = element("div");
const lookup = element("input", { id: "admin-petition", autocomplete: "off" });

async function showPetition(reference: string): Promise<void> {
  lookup.value = reference;
  tabs.select("petitions");
  await renderPetition(petitionPanel, reference, "admin");
}

/**
 * The review tab is in sections: the petitions waiting for a person (automated hides and the check modules'
 * lists), the reports, then a section for each module with its own review work. Each time the tab draws, the
 * host dispatches `admin:queue-ready` with `{ section(id, title), drop(id) }`: `section` gives the module its
 * panel (made the first time, the same element afterwards) and `drop` takes it away. A module counts what
 * waits with `admin:queue-count` (detail: { source, count }), `source` being its section's id; the count shows
 * on the section and adds to the tab's number.
 */
const HOST_SECTIONS = ["petitions", "reports"] as const;
type HostSection = (typeof HOST_SECTIONS)[number];
const isHost = (id: string): id is HostSection => (HOST_SECTIONS as readonly string[]).includes(id);
const MODULE_SECTION = /^[a-z][a-z0-9-]{0,31}$/;
const titles = new Map<string, string>();
const counts = new Map<string, number>();
function showCount(id: string): void {
  const title = titles.get(id);
  const count = counts.get(id) ?? 0;
  const tab = sections.tab(id);
  if (title && tab) tab.textContent = count ? t.t("admin.section.count", { title, count }) : title;
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  const queue = tabs.tab("queue");
  if (queue) queue.textContent = total ? t.t("admin.tab.queueCount", { count: total }) : t.t("admin.tab.queue");
}
document.addEventListener("admin:queue-count", (event) => {
  const { source, count } = (event as CustomEvent<{ source?: unknown; count?: unknown }>).detail ?? {};
  if (typeof source !== "string" || isHost(source)) return;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return;
  counts.set(source, count);
  showCount(source);
});
const modules = {
  section(id: unknown, title: unknown): HTMLElement | undefined {
    if (typeof id !== "string" || !MODULE_SECTION.test(id) || isHost(id)) return undefined;
    if (typeof title !== "string" || !title.trim()) return undefined;
    titles.set(id, title.trim().slice(0, 60));
    const panel = sections.add(id, titles.get(id)!);
    showCount(id);
    return panel;
  },
  drop(id: unknown): void {
    if (typeof id !== "string" || isHost(id) || !titles.has(id)) return;
    sections.remove(id);
    titles.delete(id);
    counts.delete(id);
    showCount(id);
  },
};

/** The petitions section: automated hides (only with a check module) and the modules' lists. */
function petitionsSection(queue: { automated?: ListItem[]; lists: ModuleList[] }, again: () => void): HTMLElement[] {
  const automated = queue.automated
    ? [
        card(
          t.t("admin.queue.automated"),
          element("p", { class: "small" }, t.t("admin.queue.automatedHelp")),
          petitionTable(queue.automated, t.t("admin.queue.noneAutomated"), again),
        ),
      ]
    : [];
  const lang = encodeURIComponent(document.documentElement.lang);
  const lists = queue.lists.map((first) => {
    const content = element("div");
    const render = (list: ModuleList) => {
      const go = (page: number) => {
        const current = beginLatestRequest(content);
        void get<{ list: ModuleList }>(
          `/api/account/admin/lists/${encodeURIComponent(list.id)}?page=${page}&lang=${lang}`,
        )
          .then((answer) => {
            if (current()) render(answer.list);
          })
          .catch(report);
      };
      content.replaceChildren(
        petitionTable(
          list.items,
          t.t("admin.bulk.empty"),
          () => go(list.page),
          list.dismissible ? list.id : undefined,
          { page: list.page, more: list.more, go },
        ),
      );
    };
    render(first);
    return card(first.title, ...(first.help ? [element("p", { class: "small" }, first.help)] : []), content);
  });
  const shown = [...automated, ...lists];
  return shown.length ? shown : [element("p", {}, t.t("admin.queue.nonePetitions"))];
}

/** `wanted` is the section the address names; without one, the first of the site's own with something waiting. */
export async function queuePanel(wanted: string | undefined): Promise<HTMLElement> {
  sections.list.setAttribute("aria-label", t.t("admin.tab.queue"));
  const panels = {} as Record<HostSection, HTMLElement>;
  for (const id of HOST_SECTIONS) {
    titles.set(id, t.t(id === "petitions" ? "admin.tab.petitions" : "admin.reports"));
    panels[id] = sections.add(id, titles.get(id)!);
  }
  const container = element("div", {}, sections.list, sections.panels);
  const show = async () => {
    const current = beginLatestRequest(container);
    const queue = await get<{ reports: Report[]; automated?: ListItem[]; lists: ModuleList[] }>(
      `/api/account/admin/queue?lang=${encodeURIComponent(document.documentElement.lang)}`,
    );
    if (!current()) return;
    counts.set("petitions", (queue.automated?.length ?? 0) + queue.lists.reduce((sum, list) => sum + list.total, 0));
    counts.set("reports", queue.reports.length);
    for (const id of HOST_SECTIONS) showCount(id);
    const again = () => void show().catch(report);
    panels.petitions.replaceChildren(...petitionsSection(queue, again));
    const reports = element(
      "ul",
      { class: "results" },
      ...(queue.reports.length
        ? queue.reports.map((row) => reportItem(row, again))
        : [element("li", {}, t.t("admin.reports.none"))]),
    );
    panels.reports.replaceChildren(card(t.t("admin.reports"), reports, element("p", {}, allReports)));
    document.dispatchEvent(new CustomEvent("admin:queue-ready", { detail: modules }));
  };
  // Earlier reports, by state, stay one step away.
  const allReports = element("details", {}, element("summary", {}, t.t("admin.reports.all")));
  const reportList = element("ul", { class: "results" });
  const state = element("select", { id: "admin-report-state" });
  for (const name of REPORT_STATUSES) state.append(element("option", { value: name }, t.t(`admin.reports.${name}`)));
  state.addEventListener("change", () => void showReports(reportList, state).catch(report));
  allReports.addEventListener("toggle", () => {
    if (allReports.open) void showReports(reportList, state).catch(report);
  });
  allReports.append(element("label", { for: "admin-report-state" }, t.t("admin.reports.state")), state, reportList);
  await show();
  sections.select(HOST_SECTIONS.find((id) => counts.get(id)) ?? "petitions");
  // A module's section the address names shows once the module adds it.
  if (wanted && wanted !== sections.selected) sections.select(wanted);
  return container;
}

export async function petitionsPanel(): Promise<HTMLElement> {
  const find = element("button", { type: "button", class: "secondary" }, t.t("admin.petition.search"));
  find.addEventListener("click", () => void showPetition(lookup.value.trim()));
  const recent = element("div");
  const showRecent = async (page = 0) => {
    const current = beginLatestRequest(recent);
    const answer = await get<{ petitions: RecentPetition[]; page: number; more: boolean }>(
      `/api/account/admin/recent?days=7&page=${page}`,
    );
    if (!current()) return;
    recent.replaceChildren(
      petitionTable(
        answer.petitions.map((row) => ({ ...row, day: row.publishedOn ?? "" })),
        t.t("admin.recent.none"),
        () => void showRecent(answer.page).catch(report),
        undefined,
        { page: answer.page, more: answer.more, go: (next) => void showRecent(next).catch(report) },
      ),
    );
  };
  await showRecent();
  return element(
    "div",
    {},
    card(
      t.t("admin.petition"),
      element("label", { for: "admin-petition" }, t.t("admin.petition.find")),
      lookup,
      element("div", { class: "actions" }, find),
      petitionPanel,
    ),
    card(t.t("admin.recent"), recent),
  );
}

export async function logPanel(): Promise<HTMLElement> {
  const { actions } = await get<{
    actions: { petitionId: string; action: string; category: string | null; day: string; automated: boolean }[];
  }>("/api/account/admin/log");
  return card(
    t.t("admin.log"),
    element(
      "ul",
      {},
      ...(actions.length
        ? actions.map((entry) =>
            element(
              "li",
              {},
              `${t.day(entry.day)} · ${t.t(entry.automated && entry.action === "unpublish" ? "history.moderation.unpublishAutomated" : `history.moderation.${entry.action}`)}${entry.category ? ` (${t.t(`moderation.category.${entry.category}`)})` : ""} · `,
              element("code", {}, entry.petitionId),
            ),
          )
        : [element("li", {}, t.t("admin.log.none"))]),
    ),
  );
}
