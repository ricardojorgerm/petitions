// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What every part of the administration section shares: the page's data, strings and status, the API's shapes, and the
 * guard that draws only the newest answer.
 */
import type { ReportStatus } from "@petitions/core";
import type { Translator } from "@petitions/core/i18n";
import type { PublicUpdate } from "@petitions/core/petition-updates";
import { MODERATION_CATEGORIES } from "@petitions/core/visibility";
import { fromBase64Url, moderationBatchChallenge, moderationNoteHash } from "@petitions/crypto";
import { ApiError, errorMessage, post } from "../../lib/site/api.ts";
import { element, status } from "../../lib/site/dom.ts";
import { readPageData, type BasePageData } from "../../lib/site/page.ts";
import { getAssertion } from "../../lib/account/webauthn.ts";

export function card(title: string, ...children: (Node | string)[]): HTMLElement {
  return element("section", { class: "card" }, element("h3", {}, title), ...children);
}

export interface Report {
  id: string;
  petitionSlug: string | null;
  reason: string;
  details: string;
  day: string;
  fromAuthor: boolean;
  status: ReportStatus;
  actionId: string | null;
}
export interface Moderation {
  hidden: boolean;
  signaturesBlocked: boolean;
  removedOn: string | null;
  revision: number;
}

export interface PetitionDetail {
  updates: PublicUpdate[];
  id: string;
  slug: string;
  state: string;
  moderation: Moderation;
  actions: string[];
  text: { title: string; summary: string; recipient: string; sections: { title: string; body: string }[] } | null;
  history: { action: string; category: string | null; note: string; day: string; actor: string }[];
  reports: Report[];
  signals: Signal[];
}
/** What a check module found; plain text from a module, shown only as text. */
export interface Signal {
  category: string;
  summary: string;
  confidence: number;
  day: string;
}
/** A petition in a queue list, with what a bulk action needs. */
export interface ListItem {
  id: string;
  slug: string;
  title: string;
  state: string;
  moderation: Moderation;
  signals: Signal[];
  /** Automated hides: the category and day of the hide. Module lists: the module's plain-text note. */
  category?: string | null;
  day?: string;
  note?: string;
}
/** A list a check module adds to the queue, with its own title and help. */
export interface ModuleList {
  id: string;
  title: string;
  help: string;
  dismissible: boolean;
  page: number;
  more: boolean;
  total: number;
  items: ListItem[];
}
export interface RecentPetition {
  id: string;
  slug: string;
  title: string;
  state: string;
  publishedOn: string | null;
  moderation: Moderation;
  signals: Signal[];
}

export interface AdminStatus {
  administrator: boolean;
  setupPending: boolean;
  policyVersion: string;
}

const page = readPageData<BasePageData>();
export const data = page.data;
/** The page's strings until the section's own arrive. */
export let t: Translator = page.t;
export let statusInfo: AdminStatus = { administrator: false, setupPending: false, policyVersion: "" };
export function useTranslator(translator: Translator): void {
  t = translator;
}
/** The account's standing as the administrator, from the administration API. */
export function useStatus(next: AdminStatus): void {
  statusInfo = next;
}
export const report = (error: unknown) => status(errorMessage(error, t), "error", "admin-status");
const CATEGORIES: readonly string[] = MODERATION_CATEGORIES;
/** One petition's answer to a decision: done, or why not. */
export type ModerationResult = { petitionId: string } & ({ ok: true } | { ok: false; error: string });

/** Sends one decision on one or several petitions, bound to its own nonce and passkey prompt. */
export async function sendModerationDecision(
  items: readonly { petitionId: string; expectedRevision: number }[],
  action: string,
  category: string | null,
  note: string,
): Promise<ModerationResult[]> {
  const content = {
    items,
    category,
    policyVersion: statusInfo.policyVersion,
    noteHash: await moderationNoteHash(note),
  };
  const { nonce } = await post<{ nonce: string }>("/api/account/admin/moderation/batch/nonce", {});
  const assertion = await getAssertion(
    await moderationBatchChallenge(action, content, fromBase64Url(nonce)),
    data.rpId,
  );
  const body = { action, category, items, note, nonce, assertion: assertion.response };
  const send = async () =>
    (await post<{ results: ModerationResult[] }>("/api/account/admin/moderation/batch", body)).results;
  try {
    return await send();
  } catch (error) {
    // No answer, or one that says nothing: the same request again is answered from what the batch recorded.
    if (error instanceof ApiError && error.status > 0 && error.status < 500) throw error;
    return send();
  }
}

/** The preselected reason per action; republish and unblock carry none. */
const PRESELECTED: Record<string, string | null> = {
  unpublish: "under-review",
  uphold: "under-review",
  block: "spam",
  remove: "spam",
  republish: null,
  unblock: null,
};

/**
 * The reason for `action`'s decision: hidden for an action that carries none, else set to `suggested` (a check's
 * suspicion) when it is a reason, or to the action's preset.
 */
export function reasonPicker(
  action: HTMLSelectElement,
  id: string,
  suggested?: string | null,
): { field: HTMLElement; reason(): string | null } {
  const select = element("select", { id });
  for (const name of CATEGORIES) select.append(element("option", { value: name }, t.t(`moderation.category.${name}`)));
  const field = element("div", {}, element("label", { for: id }, t.t("admin.action.category")), select);
  const sync = () => {
    const preset = PRESELECTED[action.value] ?? null;
    field.hidden = preset === null;
    if (preset !== null) select.value = suggested && CATEGORIES.includes(suggested) ? suggested : preset;
  };
  action.addEventListener("change", sync);
  sync();
  return { field, reason: () => (field.hidden ? null : select.value) };
}
