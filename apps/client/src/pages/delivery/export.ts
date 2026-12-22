// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Opening a list (one passkey prompt binds the export, and the site logs it before serving the sealed rows) and drawing
 * delivery lists from it until the author closes it: each laid out at once, its file drawn page by page as a
 * download or an upload takes it.
 */
import type { RetrievalKind } from "@petitions/core";
import {
  exportChallenge,
  toHex,
  fromBase64Url,
  fromHex,
  hkdfSha256,
  hmacSha256,
  unwrapPetitionKey,
  utf8,
  LABELS,
} from "@petitions/crypto";
import { mountRasterOutput } from "../../lib/delivery/raster-output.ts";
import { savePdf } from "../../lib/delivery/saving.ts";
import { errorMessage, get, post } from "../../lib/site/api.ts";
import { noteIdentified } from "../../lib/site/identified.ts";
import { byId, element, hide, show, status, wasCancelled, withBusy } from "../../lib/site/dom.ts";
import { onSignOutElsewhere, type UnlockedAccount } from "../../lib/account/index.ts";
import {
  cancelRenderer,
  closeRenderer,
  drawInRenderer,
  layoutInRenderer,
  onRendererStopped,
  openInRenderer,
  previewInRenderer,
} from "../../lib/delivery/renderer.ts";
import type { OpenRequest, OpenResult } from "../../workers/render-core.ts";
import { authorDetails, authorDetailsReady, data, passkeyUnlocking, state, t } from "./context.ts";
import { forgetSharingLink, offerSharing } from "./sharing.ts";
import type { DrawnFile } from "../shared-list.ts";

/** The page opens full lists: every signature so far. */
const LIST_KIND = "full" satisfies RetrievalKind;

/**
 * Cancel, from the moment it shows: a click while the page still prepares the work (the petition's key) stops it
 * before it reaches the renderer, and one after is passed on to the renderer.
 */
let cancelled = new AbortController();
function startRender(): AbortController {
  cancelled = new AbortController();
  cancelled.signal.addEventListener("abort", () => void cancelRenderer(), { once: true });
  return cancelled;
}

async function loadPetitionPrivateKey(unlocked: UnlockedAccount): Promise<Uint8Array> {
  const fromKeyring = unlocked.keyring.petitionKeys[data.petitionId];
  if (fromKeyring) return fromBase64Url(fromKeyring);
  const wrap = authorDetails().privateKeyWraps.find((candidate) => candidate.wrapId === "amk");
  if (!wrap) throw new Error("no petition key");
  return unwrapPetitionKey(unlocked.amk, data.petitionId, fromBase64Url(wrap.wrapped));
}

/**
 * Prepares an export with the site and binds it with one passkey prompt (the site logs it), then opens the list in the
 * renderer, where it stays until the author closes it.
 */
export async function openList(): Promise<NonNullable<typeof state.opened>> {
  const { signal } = startRender();
  await authorDetailsReady;
  // In the petition's language, whatever the page's: fetched before the export is logged.
  const printedIn = await get<Pick<OpenRequest, "locale" | "messages">>(
    `/api/author/petitions/${data.petitionId}/list-messages`,
  );
  const prepared = await post<{
    exportNo: number;
    nonce: string;
    versionHash: string;
  }>(`/api/author/petitions/${data.petitionId}/export/prepare`, {});
  if (toHex(fromBase64Url(prepared.versionHash)) !== authorDetails().versionHashHex)
    throw new Error("export version mismatch");
  const challenge = await exportChallenge(
    data.petitionId,
    fromBase64Url(prepared.versionHash),
    prepared.exportNo,
    LIST_KIND,
    fromBase64Url(prepared.nonce),
  );
  // Before the export is confirmed: an account that does not open leaves no retrieval logged.
  const { assertion, unlocked } = await passkeyUnlocking(challenge);
  signal.throwIfAborted();
  const { resumeToken } = await post<{ resumeToken: string }>(`/api/author/petitions/${data.petitionId}/export`, {
    kind: LIST_KIND,
    exportNo: prepared.exportNo,
    nonce: prepared.nonce,
    assertion: assertion.response,
  });
  signal.throwIfAborted();
  status(t.t("delivery.opening"));
  showCancel(true);
  const privateKey = await loadPetitionPrivateKey(unlocked);
  let result: OpenResult;
  try {
    signal.throwIfAborted();
    result = await openInRenderer(data.renderer, {
      type: "open",
      authorEvidence: authorDetails().publishEvidence,
      privateKey,
      versionHash: fromHex(authorDetails().versionHashHex),
      submissions: [],
      notices: [],
      nextPage: `/api/author/exports/${resumeToken}`,
      petitionId: data.petitionId,
      guestSignatures: authorDetails().document.guestSignatures === true,
      fields: authorDetails().document.signerFields,
      ...printedIn,
      exportNo: prepared.exportNo,
    });
  } finally {
    // The worker is sent a copy, which it wipes; this one is wiped here, whether or not the list opened.
    privateKey.fill(0);
    // The renderer fetched the list with the session cookie, as the page's own requests do.
    noteIdentified();
  }
  showCancel(false);
  const exportId = `${data.petitionId}-${prepared.exportNo}-${data.today}`;
  const pattern = await deriveExportPattern(unlocked, exportId);
  // Closed or cancelled while it opened: stop here, before drawing starts a fresh cancel.
  signal.throwIfAborted();
  state.opened = { exportNo: prepared.exportNo, exportId, pattern };
  showOpened(result);
  showWhetherOpen();
  return state.opened;
}

/** What opening found, beside the list: withdrawals counted, rows set aside by reason, notices not applied. */
function showOpened(result: OpenResult): void {
  const notes: Node[] = [];
  if (result.withdrawnCount)
    notes.push(element("p", {}, t.t("delivery.review.withdrawn", { count: result.withdrawnCount })));
  if (result.setAside.length) {
    const byReason = new Map<string, number>();
    for (const row of result.setAside) byReason.set(row.reason, (byReason.get(row.reason) ?? 0) + 1);
    notes.push(
      element("p", {}, t.t("delivery.setAside", { count: result.setAside.length })),
      element(
        "ul",
        { class: "small" },
        ...[...byReason].map(([reason, count]) => element("li", {}, `${t.t(`delivery.setAside.${reason}`)}: ${count}`)),
      ),
    );
  }
  if (result.unreadableNotices)
    notes.push(element("p", {}, t.t("delivery.unreadableNotices", { count: result.unreadableNotices })));
  if (result.uncheckedNotices)
    notes.push(element("p", {}, t.t("delivery.uncheckedNotices", { count: result.uncheckedNotices })));
  byId("opened-summary").replaceChildren(...notes);
}

/** While a list is open it can be closed, and opening is no longer the next step. */
function showWhetherOpen(): void {
  const open = state.opened !== undefined;
  show(byId("close-list"), open);
  byId("extract").classList.toggle("secondary", open);
}

async function deriveExportPattern(unlocked: UnlockedAccount, exportId: string): Promise<Uint8Array> {
  const key = await hkdfSha256(unlocked.amk, data.petitionId, LABELS.exportPattern);
  return (await hmacSha256(key, utf8(exportId))).slice(0, 8);
}

/** The cancel button shown while the page prepares, the worker opens or lays out, and a file is drawn. */
export function showCancel(visible: boolean): void {
  show(byId("cancel-render"), visible);
}
byId("cancel-render").addEventListener("click", () => cancelled.abort());

/** Back to opening a list, once the renderer no longer holds one: what was drawn from it goes too. */
function forgetOpenedList(): void {
  forgetSharingLink();
  clearOutput();
  state.opened = undefined;
  byId("opened-summary").replaceChildren();
  showWhetherOpen();
}

let disposeOutput: (() => void) | undefined;
/** Takes away what was laid out: the preview, the offers of its file and the offer to publish the count. */
function clearOutput(): void {
  disposeOutput?.();
  disposeOutput = undefined;
  hide(byId("publish-count-box"));
  state.listCount = undefined;
  offerSharing(undefined);
}

/** Closes the open list and all drawn from it, and stops opening or drawing one: the renderer holding it is ended. */
export function closeOpenedList(): void {
  closeRenderer();
  cancelled.abort();
  forgetOpenedList();
}

export function showFailure(error: unknown): void {
  status(wasCancelled(error) ? t.t("delivery.cancelled") : errorMessage(error, t), "error");
}
onRendererStopped((reason) => {
  forgetOpenedList();
  showFailure(reason);
});
window.addEventListener("pagehide", closeOpenedList);
onSignOutElsewhere(closeOpenedList);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
/** The list's file as its pages are drawn, each when it is asked for, showing the drawing's progress in `progressKey`. */
async function* drawnFile(pageCount: number, progressKey: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  for (let page = 0; page < pageCount; page++) {
    // A bar, not the status: a screen reader would read out every page.
    byId<HTMLProgressElement>("render-bar").value = Math.round((100 * page) / pageCount);
    byId("render-label").textContent = t.t(progressKey, { done: page, total: pageCount });
    signal.throwIfAborted();
    const bytes = new Uint8Array(await (await drawInRenderer(data.renderer, page)).arrayBuffer());
    // Cancelled, or the list closed, while the page was drawn: it goes no further.
    signal.throwIfAborted();
    yield bytes;
  }
}

/**
 * Draws the laid-out list's file once for `take`, which pulls its pages: drawing waits while `take` does. One drawing
 * runs at a time: until it ends, no other starts and no list is laid out. Cancel, closing the list, signing out and
 * leaving the page stop it, failing `take`. Resolves false, doing nothing, while another drawing runs.
 */
async function drawFile(pageCount: number, progressKey: string, take: Parameters<DrawnFile["draw"]>[1]) {
  const drawing = withBusy([byId<HTMLButtonElement>("extract"), byId<HTMLFieldSetElement>("drawn-list")], async () => {
    const progress = byId("render-progress");
    const cancel = startRender();
    const bar = byId<HTMLProgressElement>("render-bar");
    const label = byId("render-label");
    const hideProgress = () => {
      showCancel(false);
      hide(progress);
    };
    cancel.signal.addEventListener("abort", hideProgress, { once: true });
    status("");
    bar.value = 0;
    label.textContent = t.t(progressKey, { done: 0, total: pageCount });
    show(progress);
    showCancel(true);
    try {
      await take(drawnFile(pageCount, progressKey, cancel.signal), cancel);
      // Cancelled while the last bytes were on their way: nothing more is made of them.
      cancel.signal.throwIfAborted();
    } finally {
      cancel.signal.removeEventListener("abort", hideProgress);
      hideProgress();
    }
    return true;
  });
  return (await drawing) ?? false;
}

/** Lays out a list from the open one, with the ticked fields (every valid signature), and offers its file. */
export async function layOutDeliveryList(opened: NonNullable<typeof state.opened>, fieldIds: string[]): Promise<void> {
  const { signal } = startRender();
  showCancel(true);
  clearOutput();
  const result = await layoutInRenderer(data.renderer, {
    type: "layout",
    fieldIds,
    day: data.today,
    title: authorDetails().document.title,
    recipient: authorDetails().document.recipient.name,
    summary: authorDetails().document.summary,
    sections: authorDetails().document.sections.map((section) => ({
      title: section.title,
      body: section.body,
    })),
    versionHashHex: authorDetails().versionHashHex,
    exportId: opened.exportId,
    pattern: opened.pattern,
  }).finally(() => showCancel(false));
  // A cancel that came as the list was laid out still shows no pages.
  signal.throwIfAborted();
  status(t.t("delivery.cover.included", { count: result.printed }), "ok");
  state.listCount = result.printed;
  show(byId("publish-count-box"));
  const { pageCount } = result;
  const file: DrawnFile = {
    exportNo: opened.exportNo,
    draw: (progressKey, take) => drawFile(pageCount, progressKey, take),
  };
  const filename = `${data.slug}-${opened.exportNo}`;
  disposeOutput = mountRasterOutput({
    t,
    filename,
    pageCount,
    preview: (page) => previewInRenderer(data.renderer, page),
    download: () =>
      file
        .draw("delivery.received.saving", (pages, cancel) => savePdf(`${filename}.pdf`, () => pages, cancel))
        .then((saved) => saved && status(t.t("delivery.received.saved"), "ok"), showFailure),
  });
  offerSharing(file);
}
