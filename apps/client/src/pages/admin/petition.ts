// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * One petition as the administrator reviews it: its text, updates, the checks' findings, history and reports,
 * and the decision form. A report opens its petition in place and a petition lists its reports, so the two
 * entries live here together.
 */
import type { ReportStatus } from "@petitions/core";
import { MODERATION_NOTE_MAX } from "@petitions/core/constants";
import { lifecycleChallenge } from "@petitions/crypto";
import { get, post } from "../../lib/site/api.ts";
import { CodedError } from "../../lib/site/coded-error.ts";
import { updateCard } from "../../lib/petitions/updates.ts";
import { beginLatestRequest, element, petitionPath, status } from "../../lib/site/dom.ts";
import { runSignedAction, signedPost } from "../../lib/account/signed-action.ts";
import {
  data,
  reasonPicker,
  report,
  sendModerationDecision,
  t,
  type PetitionDetail,
  type Report,
  type Signal,
} from "./context.ts";

/** A check's findings, as text: category, confidence and its short summary. */
function signalList(signals: readonly Signal[]): HTMLElement {
  return element(
    "ul",
    { class: "admin-signals" },
    ...signals.map((signal) =>
      element(
        "li",
        {},
        `${t.day(signal.day)} · ${signal.category === "none" ? t.t("admin.checks.none") : t.t(`moderation.category.${signal.category}`)} · ${t.t("admin.checks.confidence", { percent: Math.round(signal.confidence * 100) })}`,
        ...(signal.summary ? [element("br"), element("span", { class: "small" }, signal.summary)] : []),
      ),
    ),
  );
}

/** One petition's decision: a batch of one, which carries the note. */
async function submitModerationDecision(
  petition: PetitionDetail,
  action: string,
  category: string | null,
  note: string,
): Promise<void> {
  const items = [{ petitionId: petition.id, expectedRevision: petition.moderation.revision }];
  const result = (await sendModerationDecision(items, action, category, note))[0]!;
  if (!result.ok) throw new CodedError(result.error);
  status(t.t("admin.action.done"), "ok", "admin-status");
}

function stateLine(petition: PetitionDetail): string {
  const moderation = petition.moderation;
  const flags = moderation.removedOn
    ? [t.t("admin.petition.removed")]
    : [
        moderation.hidden ? t.t("admin.petition.hidden") : t.t("admin.petition.public"),
        ...(moderation.signaturesBlocked ? [t.t("admin.petition.blocked")] : []),
      ];
  return t.t("admin.petition.state", { state: `${t.t(`petition.state.${petition.state}`)} · ${flags.join(" · ")}` });
}

/** A report can be listed twice (open, and in the full history), so each card gets its own id. */
let reviewCards = 0;

/** `onChange` refreshes the list after a status change; a refresh that fails is reported like the change. */
export function reportItem(row: Report, onChange: () => void | Promise<void>, reviewable = true): HTMLLIElement {
  const head = element(
    "div",
    { class: "review-head" },
    element(
      "span",
      { class: "chip" },
      t.t(row.fromAuthor ? "admin.reports.fromAuthor" : `report.reason.${row.reason}`),
    ),
    ...(row.actionId ? [element("span", { class: "chip" }, t.t("admin.reports.acted"))] : []),
    element("span", { class: "small muted" }, `${row.day} · ${row.petitionSlug ?? t.t("admin.reports.noPetition")}`),
  );
  const buttons = element("div", { class: "actions" });
  const move = (label: string, next: ReportStatus) => {
    const button = element("button", { type: "button", class: "secondary" }, label);
    button.addEventListener(
      "click",
      () => void post(`/api/account/admin/reports/${row.id}`, { status: next }).then(onChange).catch(report),
    );
    buttons.append(button);
  };
  if (row.status === "open") move(t.t("admin.reports.toReview"), "review");
  if (row.status !== "closed") move(t.t("admin.reports.close"), "closed");
  else move(t.t("admin.reports.reopen"), "open");
  // The petition, its public updates, findings, history and the decision form open right here: no jump to
  // another tab, so the report, the text it is about and the decision stay in one view.
  const card = ++reviewCards;
  const inline = element("div", { class: "review-inline", id: `review-${card}` });
  inline.hidden = true;
  // Inside a petition's own review its reports are listed without the button (it is already open).
  if (row.petitionSlug && reviewable) {
    let reviewLoadStarted = false;
    const toggle = element(
      "button",
      { type: "button", "aria-expanded": "false", "aria-controls": inline.id },
      t.t("admin.reports.reviewHere"),
    );
    toggle.addEventListener("click", () => {
      inline.hidden = !inline.hidden;
      toggle.setAttribute("aria-expanded", String(!inline.hidden));
      toggle.textContent = t.t(inline.hidden ? "admin.reports.reviewHere" : "admin.reports.hideReview");
      if (!inline.hidden && !reviewLoadStarted) {
        reviewLoadStarted = true;
        void renderPetition(inline, row.petitionSlug!, `report-${card}`);
      }
    });
    buttons.prepend(toggle);
  }
  // Untrusted text: set as text, never as markup.
  return element(
    "li",
    { class: "review-item" },
    head,
    element("p", { class: "review-details" }, row.details),
    buttons,
    ...(reviewable ? [inline] : []),
  );
}

/**
 * The whole entry for one petition, into `container`: text, updates, findings, history, reports and the
 * action form. Ids carry `prefix`, so several entries can be open at once (rows of a table). After a
 * decision, `after` runs (a table reloads); without it the entry shows itself again.
 */
export async function renderPetition(
  container: HTMLElement,
  reference: string,
  prefix: string,
  after?: () => void,
): Promise<void> {
  const refreshPetitionView = () => (after ? after() : void renderPetition(container, reference, prefix));
  const current = beginLatestRequest(container);
  try {
    const petition = await get<PetitionDetail>(`/api/account/admin/petitions?ref=${encodeURIComponent(reference)}`);
    if (!current()) return;
    const text = petition.text
      ? element(
          "details",
          {},
          element("summary", {}, t.t("admin.petition.text")),
          element("p", {}, element("strong", {}, petition.text.title)),
          element("p", {}, petition.text.summary),
          element("p", {}, petition.text.recipient),
          ...petition.text.sections.flatMap((section) => [
            element("h4", {}, section.title),
            element("p", {}, section.body),
          ]),
        )
      : "";
    const history = element(
      "ul",
      {},
      ...(petition.history.length
        ? petition.history.map((entry) =>
            element(
              "li",
              {},
              `${t.day(entry.day)} · ${t.t(entry.actor === "automated" && entry.action === "unpublish" ? "history.moderation.unpublishAutomated" : `history.moderation.${entry.action}`)}${entry.category ? ` (${t.t(`moderation.category.${entry.category}`)})` : ""}${entry.note ? ` · ${entry.note}` : ""}`,
            ),
          )
        : [element("li", {}, t.t("admin.petition.noHistory"))]),
    );
    const reports = element("ul", {}, ...petition.reports.map((row) => reportItem(row, refreshPetitionView, false)));
    const action = element("select", { id: `${prefix}-action` });
    const note = element("textarea", { id: `${prefix}-note`, maxlength: String(MODERATION_NOTE_MAX), rows: "3" });
    for (const name of petition.actions) action.append(element("option", { value: name }, t.t(`admin.action.${name}`)));
    const category = reasonPicker(action, `${prefix}-category`);
    const apply = element("button", { type: "button" }, t.t("admin.action.apply"));
    apply.addEventListener("click", () => {
      const question = t.t("admin.action.confirm", {
        action: t.t(`admin.action.${action.value}`),
        title: petition.text?.title ?? petition.slug,
        link: `${data.origin}/${petition.slug}`,
      });
      void runSignedAction(
        apply,
        t,
        async () => {
          if (!confirm(question)) return;
          await submitModerationDecision(petition, action.value, category.reason(), note.value);
          refreshPetitionView();
        },
        "admin-status",
      );
    });
    container.replaceChildren(
      element(
        "p",
        {},
        element("a", { href: petitionPath(petition.slug) }, `/${petition.slug}`),
        element("br"),
        stateLine(petition),
      ),
      text,
      element("h4", {}, t.t("admin.review.updates", { count: petition.updates.length })),
      ...(petition.updates.length ? [] : [element("p", { class: "small muted" }, t.t("admin.review.noUpdates"))]),
      ...petition.updates.map((update) =>
        updateCard(
          t,
          update,
          [
            element(
              "p",
              { class: "review-head" },
              element("span", { class: "chip" }, t.t(`updates.type.${update.type}`)),
              element("span", { class: "small muted" }, t.day(update.day)),
            ),
            element("h4", {}, update.title),
          ],
          (remove) => {
            const path = `/api/account/admin/petitions/${petition.id}/updates`;
            const action = { kind: "remove-update", seq: update.seq };
            void runSignedAction(
              remove,
              t,
              async () => {
                await signedPost(
                  `${path}/remove`,
                  { seq: update.seq },
                  (nonce) => lifecycleChallenge(petition.id, "petition-update", action, nonce),
                  `${path}/nonce`,
                );
                refreshPetitionView();
              },
              "admin-status",
            );
          },
        ),
      ),
      ...(petition.signals.length
        ? [element("h4", {}, t.t("admin.checks.findings")), signalList(petition.signals)]
        : []),
      element("h4", {}, t.t("admin.petition.history")),
      history,
      ...(petition.reports.length ? [element("h4", {}, t.t("admin.petition.reports")), reports] : []),
      element("h4", {}, t.t("admin.action")),
      ...(petition.actions.length
        ? [
            element("label", { for: action.id }, t.t("admin.action")),
            action,
            category.field,
            element("label", { for: note.id }, t.t("admin.action.note")),
            note,
            element("div", { class: "actions" }, apply),
          ]
        : [element("p", {}, t.t("admin.action.none"))]),
    );
  } catch (error) {
    if (!current()) return;
    container.replaceChildren(element("p", {}, t.t("admin.petition.notFound")));
    report(error);
  }
}
