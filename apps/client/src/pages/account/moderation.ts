// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { get, post } from "../../lib/site/api.ts";
import { element } from "../../lib/site/dom.ts";
import { verifiedLog } from "../../lib/site/transparency.ts";
import { t, report, readAccountDataWithCache, moderationView, type ModerationView } from "./context.ts";

/**
 * The author's view of the site's decisions on one petition: each action with its fixed explanation and terms
 * clause, any note, that people decided, and a review request; nothing when there are none.
 */
export async function moderationNotice(petitionId: string, fromSite = true): Promise<HTMLElement | undefined> {
  const cached = await readAccountDataWithCache(
    `moderation-${petitionId}`,
    () => get<ModerationView>(`/api/author/petitions/${petitionId}/moderation`),
    fromSite,
    moderationView,
  ).catch(() => undefined);
  // The public decisions come from the verified log, so a later one shows without an identified request;
  // the private note joins from the author's own view, here once the next check-in brings it.
  const log = await verifiedLog().catch(() => undefined);
  const logged = log && (log.moderation[petitionId] ?? []);
  const unmatchedPrivateActions = [...(cached?.actions ?? [])];
  const actions = logged
    ? logged.map((entry) => {
        const index = unmatchedPrivateActions.findIndex(
          (own) => own.day === entry.day && own.action === entry.action && own.category === entry.category,
        );
        const own = index >= 0 ? unmatchedPrivateActions.splice(index, 1)[0] : undefined;
        return { ...entry, note: own?.note ?? "", pending: own === undefined };
      })
    : (cached?.actions ?? []).map((entry) => ({ ...entry, automated: entry.automated === true, pending: false }));
  if (actions.length === 0) return undefined;
  const view = cached ?? { moderation: { removedOn: null }, reviewRequests: [] };
  const box = element("div", { class: "notice warn" }, element("strong", {}, t.t("account.moderation.title")));
  const list = element("ul");
  for (const entry of actions) {
    const label = `${entry.day} · ${t.t(entry.automated && entry.action === "unpublish" ? "history.moderation.unpublishAutomated" : `history.moderation.${entry.action}`)}`;
    list.append(
      element(
        "li",
        {},
        label,
        ...(entry.category ? [element("br"), t.t(`moderation.reason.${entry.category}`)] : []),
        ...(entry.note ? [element("br"), t.t("account.moderation.note", { note: entry.note })] : []),
        ...(entry.pending
          ? [element("br"), element("span", { class: "small muted" }, t.t("account.moderation.detailsPending"))]
          : []),
      ),
    );
  }
  // Automated hides are said to be automated; every other decision, and every review, is a person's.
  box.append(
    list,
    ...(actions.some((entry) => entry.automated)
      ? [element("p", { class: "small" }, t.t("account.moderation.automated"))]
      : []),
    element(
      "p",
      { class: "small" },
      t.t(
        actions.some((entry) => entry.automated) ? "account.moderation.byPeopleOthers" : "account.moderation.byPeople",
      ),
    ),
  );
  box.append(
    element(
      "p",
      { class: "small" },
      t.t("account.moderation.ownSite"),
      " ",
      element("a", { href: "/termos#o-seu-site" }, t.t("account.moderation.ownSiteLink")),
    ),
  );
  if (view.moderation.removedOn || actions.some((entry) => entry.action === "remove"))
    box.append(element("p", {}, element("a", { href: "/ajuda#oficial" }, t.t("moderation.otherPlaces"))));
  const last = view.reviewRequests.at(-1);
  if (last && last.status !== "closed") {
    box.append(
      element(
        "p",
        {},
        t.t("account.moderation.requested", { day: last.day, status: t.t(`account.moderation.status.${last.status}`) }),
      ),
    );
  } else {
    const message = element("textarea", {
      maxlength: "2000",
      rows: "2",
      "aria-label": t.t("account.moderation.requestHint"),
    });
    const request = element("button", { type: "button", class: "secondary" }, t.t("account.moderation.request"));
    request.addEventListener(
      "click",
      () =>
        void post(`/api/author/petitions/${petitionId}/review-request`, { message: message.value })
          .then(async () => box.replaceWith((await moderationNotice(petitionId)) ?? box))
          .catch(report),
    );
    box.append(
      element("p", { class: "small" }, t.t("account.moderation.requestHint")),
      message,
      element("div", { class: "actions" }, request),
    );
  }
  return box;
}
