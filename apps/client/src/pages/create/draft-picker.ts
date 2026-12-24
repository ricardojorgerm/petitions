// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Choosing a draft: this browser's copies and the account's, newest line of writes first. */
import { get, PageNotice } from "../../lib/site/api.ts";
import { beginLatestRequest, byId, element, show, status, focusSection } from "../../lib/site/dom.ts";
import { DraftStore, type DraftLineage } from "../../lib/petitions/drafts.ts";
import { report, type Draft, data, t, session, editor } from "./context.ts";
import { resetSlug } from "./slug.ts";
import { stopGoalAnimation } from "./goal-animation.ts";
import { persist, offerUndo } from "./draft-form.ts";
import { applyDraftToEditor } from "./apply-draft.ts";
import { newDraft } from "./document.ts";
import { goToEditorStep } from "./steps.ts";

/** Opens `draftValues` in the editor, in a store of its own that continues `lineage`; a new draft has none. */
export async function selectDraft(draftValues: Draft, lineage?: DraftLineage, resume = 1): Promise<void> {
  // A list still loading no longer replaces the editor.
  beginLatestRequest(editor);
  editor.store = new DraftStore(session.unlocked!, {
    quietHours: data.identifiedWindowHours,
    ...(lineage ? { lineage } : {}),
  });
  show(byId("copy-draft"), false);
  offerUndo(null);
  applyDraftToEditor(draftValues);
  resetSlug(draftValues);
  show(byId("draft-picker"), false);
  show(byId("preparation"), false);
  show(byId("editor"));
  // A publication already prepared resumes on the signing step, where it is sent (or retried).
  await goToEditorStep(draftValues.pending ? 6 : Math.max(1, Math.min(6, resume)), false);
}
/**
 * A browser copy is out of date when the account holds a later revision that this copy's line of writes
 * never produced: another tab or device saved since. Saving or publishing it would only meet a conflict.
 */
function localOutOfDate(local: DraftLineage, account: DraftLineage | undefined): boolean {
  if (!account || account.revision === local.revision) return false;
  return !account.knownCiphertextHashes.every((hash) => local.knownCiphertextHashes.includes(hash));
}
/** Opens a listed copy; the draft being edited is saved in this browser first, and a failed upload does not stop that. */
async function openDraftCopy(copy: { draft: Draft } & DraftLineage): Promise<void> {
  if (editor.draft) {
    await persist({ waitFor: "checkpoint" }).catch(() => undefined);
    if (!editor.localSaved) throw new PageNotice(t.t("create.unsaved"));
  }
  await selectDraft(copy.draft, copy, copy.draft.editorStep ?? 1);
}
/** The draft list; with `openWhenEmpty`, an account with no drafts goes straight to a new one instead. */
export async function showDraftPicker(openWhenEmpty = false): Promise<void> {
  const current = beginLatestRequest(editor);
  const { copies: local, unreadable } = await editor
    .store!.listLocalCopies()
    .catch(() => ({ copies: [], unreadable: 1 }));
  let remote: ({ id: string; draft: Draft } & DraftLineage)[] = [];
  // A draft that cannot be read, here or in the account, is left out, the others are listed, and no new draft
  // opens in its place.
  let unread = unreadable > 0;
  try {
    const { ids } = await get<{ ids: string[] }>("/api/account/blobs/draft");
    const copies = await Promise.all(
      ids.map(async (id) => {
        const copy = await editor.store!.remote(id).catch(() => void (unread = true));
        return copy?.draft ? { ...copy, id, draft: copy.draft } : undefined;
      }),
    );
    remote = copies.filter((copy) => copy !== undefined);
  } catch {
    /* Offline copies remain selectable. */
  }
  if (!current()) return;
  const list = byId("draft-list");
  list.replaceChildren();
  const accountCopies = new Map(remote.map((r) => [r.id, r]));
  const choices = [
    ...local.map((c) => ({
      draft: c.draft,
      revision: c.revision,
      updatedAt: c.updatedAt,
      knownCiphertextHashes: c.knownCiphertextHashes,
      local: true,
      outOfDate: localOutOfDate(c, accountCopies.get(c.draft.petitionId)),
    })),
    ...[...accountCopies.values()].map((c) => ({ ...c, updatedAt: 0, local: false, outOfDate: false })),
  ];
  const groups = new Map<string, typeof choices>();
  for (const c of choices) groups.set(c.draft.petitionId, [...(groups.get(c.draft.petitionId) ?? []), c]);
  // The browser copy is only a retry buffer: one that never saw the account's current copy comes after it.
  const rank = (c: (typeof choices)[number]) => (c.outOfDate ? 2 : c.local ? 0 : 1);
  for (const [id, copies] of groups)
    groups.set(
      id,
      [...copies].sort((a, b) => rank(a) - rank(b)),
    );
  const copyLabel = (c: (typeof choices)[number]) =>
    c.local
      ? `${t.t("create.localCopy")} · ${new Date(c.updatedAt).toLocaleString(t.locale)}${c.outOfDate ? ` · ${t.t("create.outOfDate")}` : ""}`
      : t.t("create.accountCopy");
  for (const copies of groups.values()) {
    const c = copies[0]!;
    const button = element(
      "button",
      { type: "button", class: "link" },
      `${c.draft.title || t.t("create.untitled")} · ${copyLabel(c)}`,
    );
    button.addEventListener("click", () => void openDraftCopy(c).catch(report));
    const title = c.draft.title || t.t("create.untitled");
    const remove = element(
      "button",
      { type: "button", class: "secondary small", "aria-label": `${t.t("create.deleteAllCopies")} — ${title}` },
      t.t("create.deleteAllCopies"),
    );
    remove.addEventListener(
      "click",
      () =>
        void (async () => {
          if (!confirm(t.t("create.draft.deleteConfirm", { title }))) return;
          const id = c.draft.petitionId;
          if (editor.draft?.petitionId === id) {
            clearTimeout(editor.timer);
            editor.draft = undefined;
          }
          const current = beginLatestRequest(editor);
          await editor.store!.discard(id);
          if (current()) await showDraftPicker();
          status(t.t("create.draft.deleted"), "ok");
        })().catch(report),
    );
    const group = element("li", { class: "draft-group" }, button);
    if (copies.length > 1) {
      const alternatives = element("ul", { class: "results" });
      for (const copy of copies.slice(1)) {
        const open = element("button", { type: "button", class: "link" }, copyLabel(copy));
        open.addEventListener("click", () => void openDraftCopy(copy).catch(report));
        alternatives.append(element("li", {}, open));
      }
      group.append(
        element(
          "details",
          {},
          element("summary", {}, t.t("create.moreCopies", { count: copies.length - 1 })),
          alternatives,
        ),
      );
    }
    group.append(element("div", { class: "draft-delete" }, remove));
    list.append(group);
  }
  stopGoalAnimation();
  if (openWhenEmpty && !choices.length && !unread) {
    await selectDraft(await newDraft());
    return;
  }
  show(byId("editor"), false);
  show(byId("no-drafts"), !choices.length);
  show(byId("draft-picker"));
  focusSection(byId("draft-picker"));
  const id = new URL(location.href).searchParams.get("draft");
  const selected = id === null ? undefined : groups.get(id)?.[0];
  if (selected)
    await selectDraft(
      selected.draft,
      selected,
      Number(new URL(location.href).searchParams.get("step")) || selected.draft.editorStep || 1,
    );
}
