// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Petitions as a table, with a toolbar that decides on the selection in one passkey prompt, and its pages. */
import { plural } from "@petitions/core/i18n";
import { post } from "../../lib/site/api.ts";
import { element, status } from "../../lib/site/dom.ts";
import { runSignedAction } from "../../lib/account/signed-action.ts";
import { MODERATION_BATCH_MAX } from "@petitions/core/constants";
import { reasonPicker, report, sendModerationDecision, t, type ListItem } from "./context.ts";
import { renderPetition } from "./petition.ts";

/** Actions offered in bulk. Removal erases each petition for good, so it asks a second, explicit time. */
const BULK_ACTIONS = ["unpublish", "uphold", "republish", "block", "remove"] as const;
let bulkCount = 0;

/** One action on the selected petitions, one passkey prompt per batch; false when it was called off. */
async function decideMany(items: readonly ListItem[], action: string, category: string | null): Promise<boolean> {
  const titles = items.map((item) => `• ${item.title}`).join("\n");
  if (!confirm(plural(t, "admin.bulk.confirm", items.length, { action: t.t(`admin.action.${action}`), titles })))
    return false;
  if (action === "remove" && !confirm(plural(t, "admin.bulk.confirmRemove", items.length))) return false;
  let done = 0;
  let failed = 0;
  // The site takes a limited number of petitions a request: a larger selection goes in batches, a prompt each.
  for (let start = 0; start < items.length; start += MODERATION_BATCH_MAX) {
    let pending = items.slice(start, start + MODERATION_BATCH_MAX);
    for (;;) {
      const results = await sendModerationDecision(
        pending.map((item) => ({ petitionId: item.id, expectedRevision: item.moderation.revision })),
        action,
        category,
        "",
      );
      // Petitions with no record of the change (an answer lost after the batch was cut short says only that) are offered
      // again, with a passkey prompt of their own; those refused the first time are refused again with their reason.
      const unrecorded = new Set(
        results.filter((row) => !row.ok && row.error === "not-recorded").map((row) => row.petitionId),
      );
      done += results.filter((row) => row.ok).length;
      failed += results.filter((row) => !row.ok && !unrecorded.has(row.petitionId)).length;
      pending = pending.filter((item) => unrecorded.has(item.id));
      if (!pending.length) break;
      if (!confirm(plural(t, "admin.bulk.unrecorded", pending.length))) {
        failed += pending.length;
        break;
      }
    }
  }
  status(
    failed ? t.t("admin.bulk.partial", { done, failed }) : plural(t, "admin.bulk.done", done, { done, failed }),
    failed ? "warn" : "ok",
    "admin-status",
  );
  return true;
}

/** Where a table is in a longer list, and how to move: pages come from the server. */
export interface Pager {
  page: number;
  more: boolean;
  go(page: number): void;
}

function pagerNav(pager: Pager): HTMLElement[] {
  if (pager.page === 0 && !pager.more) return [];
  const previous = element("button", { type: "button", class: "secondary" }, t.t("admin.table.previous"));
  const next = element("button", { type: "button", class: "secondary" }, t.t("admin.table.next"));
  previous.disabled = pager.page === 0;
  next.disabled = !pager.more;
  previous.addEventListener("click", () => pager.go(pager.page - 1));
  next.addEventListener("click", () => pager.go(pager.page + 1));
  return [
    element(
      "nav",
      { class: "actions", "aria-label": t.t("admin.table.pages") },
      previous,
      element("span", { "aria-current": "page" }, t.t("admin.table.page", { page: pager.page + 1 })),
      next,
    ),
  ];
}

/**
 * Petitions as a table: one row each, with a checkbox, and a title that opens the whole entry in place
 * (text, findings, history, reports and actions) beneath its row. A toolbar acts on the selection: one
 * action and reason with one passkey prompt, or, for a module's list, taking them off it.
 */
export function petitionTable(
  items: readonly ListItem[],
  empty: string,
  onChange: () => void,
  dismissList?: string,
  pager?: Pager,
): HTMLElement {
  const id = `bulk-${++bulkCount}`;
  // A removed petition is gone: nothing more can be decided on it. It is only shown on request, to look.
  const removed = items.filter((item) => item.moderation.removedOn);
  items = items.filter((item) => !item.moderation.removedOn);
  if (!items.length && !removed.length)
    return element("div", {}, element("p", {}, empty), ...(pager ? pagerNav(pager) : []));
  const boxes = items.map((item, index) =>
    element("input", { type: "checkbox", id: `${id}-${index}`, "aria-label": item.title }),
  );
  const all = element("input", { type: "checkbox", id: `${id}-all`, "aria-label": t.t("admin.bulk.selectAll") });
  const count = element("span", { class: "small", "aria-live": "polite" });
  const action = element("select", { id: `${id}-action` });
  for (const name of BULK_ACTIONS) action.append(element("option", { value: name }, t.t(`admin.action.${name}`)));
  action.value = items.every((item) => item.moderation.hidden) ? "uphold" : "unpublish";
  // A check's suspicion, where there is one, is the suggested reason.
  const suggested = items.find((item) => item.category)?.category ?? items[0]?.signals[0]?.category;
  const category = reasonPicker(action, `${id}-category`, suggested);
  const apply = element("button", { type: "button" }, t.t("admin.bulk.apply"));
  const dismiss = element("button", { type: "button", class: "secondary" }, t.t("admin.bulk.dismiss"));
  const selected = () => items.filter((_item, index) => boxes[index]!.checked);
  const refresh = () => {
    const chosen = selected().length;
    count.textContent = plural(t, "admin.bulk.selected", chosen);
    all.checked = chosen === items.length;
    all.indeterminate = chosen > 0 && chosen < items.length;
    apply.disabled = dismiss.disabled = chosen === 0;
  };
  all.addEventListener("change", () => {
    for (const box of boxes) box.checked = all.checked;
    refresh();
  });
  for (const box of boxes) box.addEventListener("change", refresh);
  apply.addEventListener("click", () => {
    void runSignedAction(
      apply,
      t,
      async () => {
        if (await decideMany(selected(), action.value, category.reason())) onChange();
      },
      "admin-status",
    );
  });
  dismiss.addEventListener("click", () => {
    const chosen = selected();
    void post(`/api/account/admin/lists/${encodeURIComponent(dismissList!)}/dismiss`, {
      petitionIds: chosen.map((item) => item.id),
    })
      .then(() => {
        status(plural(t, "admin.bulk.dismissed", chosen.length), "ok", "admin-status");
        onChange();
      })
      .catch(report);
  });
  refresh();
  const toolbar = element(
    "div",
    { class: "bulk", role: "group", "aria-label": t.t("admin.bulk.toolbar") },
    count,
    element("div", {}, element("label", { for: action.id }, t.t("admin.bulk.action")), action),
    category.field,
    element("div", { class: "actions" }, apply, ...(dismissList ? [dismiss] : [])),
  );
  const finding = (item: ListItem) => {
    const signal = item.signals[0];
    const parts = [
      ...(item.category ? [t.t(`moderation.category.${item.category}`)] : []),
      ...(item.note ? [item.note] : []),
      ...(!item.category && !item.note && signal && signal.category !== "none"
        ? [`${t.t(`moderation.category.${signal.category}`)} ${Math.round(signal.confidence * 100)}%`]
        : []),
    ];
    return parts.join(" · ") || "—";
  };
  const body = element("tbody");
  const removedRows: HTMLTableRowElement[] = [];
  for (const [index, item] of [...items, ...removed].entries()) {
    const gone = index >= items.length;
    const detailId = `${id}-detail-${index}`;
    const entry = element("div");
    const detail = element("tr", { id: detailId, hidden: "" }, element("td", { colspan: "3" }, entry));
    const toggle = element(
      "button",
      { type: "button", class: "link", "aria-expanded": "false", "aria-controls": detailId },
      // A removal erases the text, title included: the link is all that is left to name it.
      item.title || `/${item.slug}`,
    );
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(open));
      detail.hidden = !open;
      if (open && !entry.childElementCount)
        void renderPetition(entry, item.id, `${id}-${index}`, onChange).catch(report);
    });
    const state = [
      item.moderation.removedOn
        ? t.t("admin.petition.removed")
        : item.moderation.hidden
          ? t.t("admin.petition.hidden")
          : t.t("admin.petition.public"),
      ...(item.moderation.signaturesBlocked ? [t.t("admin.petition.blocked")] : []),
      ...(item.day ? [item.day] : []),
    ].join(" · ");
    body.append(
      element(
        "tr",
        {},
        element("td", {}, ...(gone ? [] : [boxes[index]!])),
        element("td", {}, toggle, element("br"), element("span", { class: "small" }, `/${item.slug} · ${state}`)),
        element("td", {}, finding(item)),
      ),
      detail,
    );
    if (gone) {
      const row = body.lastElementChild!.previousElementSibling as HTMLTableRowElement;
      row.hidden = true;
      removedRows.push(row);
    }
  }
  const table = element(
    "table",
    {},
    element(
      "thead",
      {},
      element(
        "tr",
        {},
        element("th", { scope: "col" }, all),
        element("th", { scope: "col" }, t.t("admin.table.petition")),
        element("th", { scope: "col" }, t.t("admin.table.finding")),
      ),
    ),
    body,
  );
  const showRemoved = element("input", { type: "checkbox", id: `${id}-removed` });
  showRemoved.addEventListener("change", () => {
    for (const row of removedRows) {
      row.hidden = !showRemoved.checked;
      // Closing the list of removed petitions also closes any entry opened from it.
      if (!showRemoved.checked) {
        const detail = row.nextElementSibling as HTMLTableRowElement;
        detail.hidden = true;
        row.querySelector("[aria-expanded]")?.setAttribute("aria-expanded", "false");
      }
    }
  });
  return element(
    "div",
    {},
    ...(items.length ? [toolbar] : [element("p", {}, empty)]),
    table,
    ...(pager ? pagerNav(pager) : []),
    ...(removed.length
      ? [element("label", { class: "check" }, showRemoved, t.t("admin.table.showRemoved", { count: removed.length }))]
      : []),
  );
}
