// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Sharing a delivery list as a link: the delivery page's own script for it (pages/delivery/sharing.ts). The list's file
 * is locked and uploaded as it is drawn. The link's secret is kept only in this page's memory and, sealed under the
 * account key, in the author's copy at the site.
 */
import type { SharedListStatus } from "@petitions/core";
import type { Translator } from "@petitions/core/i18n";
import {
  additionalData,
  aeadDecrypt,
  aeadEncrypt,
  fromBase64Url,
  randomBytes,
  sharedListLabel,
  toBase64Url,
} from "@petitions/crypto";
import type { UnlockedAccount } from "../lib/account/index.ts";
import { runSignedAction } from "../lib/account/signed-action.ts";
import { lockFile, sharedFileId } from "../lib/delivery/shared-file.ts";
import { copyField } from "../lib/sharing/sharing.ts";
import { CodedError, errorMessage, PageNotice, retryOnCode, type del, type post, type put } from "../lib/site/api.ts";
import { byId, focusSection, show, status, wasCancelled } from "../lib/site/dom.ts";
import { loadPageData } from "../lib/site/page.ts";
import type { DeliveryData } from "@petitions/rendering";

/** What the delivery page hands this script once, in memory (event "petitions:shared-list"). */
export interface ShareAccess {
  /** The page's own translator and requests, so the page carries one copy of each. */
  t: Translator;
  requests: { post: typeof post; put: typeof put; del: typeof del };
  /** The petition's live link as the page loaded it. */
  link: SharedListStatus | null;
  /** The account this tab holds unlocked, or else the one a passkey prompt unlocks. */
  unlockAccount(): Promise<UnlockedAccount>;
}

/** The list laid out on the page, whose file may be shared (event "petitions:drawn-list", with none once it is gone). */
export interface DrawnFile {
  exportNo: number;
  /**
   * Draws the file once for `take`, which pulls its pages, showing its progress in `progressKey`'s words; false,
   * doing nothing, while another drawing runs (pages/delivery/export.ts).
   */
  draw(
    progressKey: string,
    take: (file: AsyncIterable<Uint8Array>, cancel: AbortController) => Promise<void>,
  ): Promise<boolean>;
}

/** A part of 8 MiB may take this long to send: about 280 kbit/s. */
const PART_TIMEOUT_MS = 4 * 60_000;
/** Tries of one request over a dropped connection or a `busy` refusal, before sharing stops. */
const PART_TRIES = 3;
/** Pause before each retry, multiplied by the retry number. */
const RETRY_DELAY_MS = 1_000;

/** Retries a share request over dropped connections or `busy` refusals, stopping at once if `signal` aborts. */
const retryShare = <T>(signal: AbortSignal, attempt: () => Promise<T>): Promise<T> =>
  retryOnCode(["network", "busy"], PART_TRIES, async (retry) => {
    if (retry > 0 && !signal.aborted) {
      const pause = AbortSignal.any([signal, AbortSignal.timeout(RETRY_DELAY_MS * retry)]);
      await new Promise<void>((resolve) => pause.addEventListener("abort", () => resolve(), { once: true }));
    }
    signal.throwIfAborted();
    return attempt();
  });

const data = loadPageData<DeliveryData>();
const path = `/api/author/petitions/${data.petitionId}/shared`;
type LinkAnswer = { sharedList: SharedListStatus | null };

/** The author's copy of a link is bound to the account, petition and file. */
const authorLinkData = (account: UnlockedAccount, fileId: string) =>
  additionalData(sharedListLabel("link"), account.accountId, data.petitionId, fileId);
const sealAuthorLink = async (secret: Uint8Array, account: UnlockedAccount, fileId: string) =>
  toBase64Url(await aeadEncrypt(account.amk, secret, authorLinkData(account, fileId)));

async function openAuthorLink(link: SharedListStatus, account: UnlockedAccount): Promise<Uint8Array> {
  const sealed = fromBase64Url(link.authorLink ?? "");
  const secret = await aeadDecrypt(account.amk, sealed, authorLinkData(account, link.fileId));
  if ((await sharedFileId(secret)) === link.fileId) return secret;
  secret.fill(0);
  throw new CodedError("list-damaged");
}

/**
 * Binds the link's panel (views/author.ts): the petition's link with its status, to copy, keep longer or delete, and
 * the offer to share the drawn list. Returns the function that tells it which list is drawn now.
 */
function mountLinkPanel(access: ShareAccess): (list: DrawnFile | undefined) => void {
  const { t, requests } = access;
  let link = access.link;
  /** The live link's secret, once this page knows it. */
  let secret: Uint8Array | undefined;
  let drawn: DrawnFile | undefined;
  /** The list openings shared from here: the site shares each once. */
  const sharedOpenings = new Set<number>();
  /** The list whose sharing stopped: trying again starts over, under a new link. */
  let stopped: DrawnFile | undefined;

  const linkField = byId<HTMLInputElement>("shared-list-link");
  const copyButton = byId<HTMLButtonElement>("shared-list-copy");
  const showButton = byId<HTMLButtonElement>("shared-list-show");
  const extendButton = byId<HTMLButtonElement>("shared-list-extend");
  const deleteButton = byId<HTMLButtonElement>("shared-list-delete");
  const shareButton = byId<HTMLButtonElement>("share-list");
  const controls = [copyButton, showButton, extendButton, deleteButton, shareButton];

  function forgetSecret(): void {
    secret?.fill(0);
    secret = undefined;
  }

  function updateLink(next: SharedListStatus | null): void {
    if (next?.fileId !== link?.fileId) forgetSecret();
    link = next;
  }

  let disclosure = new AbortController();
  window.addEventListener("petitions:forget-shared-link", () => {
    disclosure.abort();
    disclosure = new AbortController();
    forgetSecret();
    refresh();
  });

  /** Shows the link and the drawn list as they are now. */
  function refresh(): void {
    show(byId("shared-list"), link !== null);
    if (link)
      byId("shared-list-status").textContent = t.t("delivery.share.status", {
        day: t.day(link.expiresOn),
        count: link.downloads,
        allowed: link.downloadsAllowed,
      });
    linkField.value = secret ? `${data.origin}/l#${toBase64Url(secret)}` : "";
    show(byId("shared-list-field"), secret !== undefined);
    show(copyButton, secret !== undefined);
    show(showButton, secret === undefined);
    const offered = drawn !== undefined && !sharedOpenings.has(drawn.exportNo);
    show(shareButton, offered);
    show(byId("share-replace"), offered && link !== null);
    byId("share-list-label").textContent = t.t(stopped && stopped === drawn ? "sign.tryAgain" : "delivery.share.make");
    byId("pdf-note").textContent = t.t(link ? "delivery.pdfNote.link" : "delivery.pdfNote");
  }

  /** Runs `work` from `control`, then shows the panel as it is now; a failure is said, with attention moved to it. */
  async function act(work: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
    const done = await runSignedAction(controls, t, async () => {
      try {
        await work(disclosure.signal);
      } finally {
        refresh();
      }
    });
    if (done === false) focusSection(byId("status"));
    return done === true;
  }

  /**
   * Locks `list`'s file under a new link's secret and uploads it part by part as it is drawn, then makes it the
   * petition's link. A part is sent again, with the same bytes, over a connection that drops or while the site is
   * busy; so is the request that completes the upload, whose answer may be lost. Nothing is shared while another
   * drawing runs.
   */
  async function share(list: DrawnFile, disclosure: AbortSignal): Promise<void> {
    const account = await access.unlockAccount();
    disclosure.throwIfAborted();
    // A new secret each time: a key never seals bytes drawn again, which may differ.
    const linkSecret = randomBytes(16);
    try {
      const fileId = await sharedFileId(linkSecret);
      disclosure.throwIfAborted();
      if (drawn !== list) return;
      let bytes = 0;
      const upload = async (file: AsyncIterable<Uint8Array>, { signal }: AbortController) => {
        const authorLink = await sealAuthorLink(linkSecret, account, fileId);
        signal.throwIfAborted();
        await requests.post(path, { exportNo: list.exportNo, fileId, authorLink });
        stopped = list;
        let n = 0;
        for await (const part of lockFile(file, linkSecret)) {
          n++;
          bytes += part.length;
          const body = new Blob([part as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" });
          await retryShare(signal, () =>
            requests.put(`${path}/parts/${n}?fileId=${fileId}`, body, PART_TIMEOUT_MS, signal),
          );
        }
      };
      if (!(await list.draw("delivery.share.sending", upload))) return;
      disclosure.throwIfAborted();
      const complete = () => requests.post<LinkAnswer>(`${path}/complete`, { fileId, bytes });
      updateLink((await retryShare(disclosure, complete)).sharedList);
      sharedOpenings.add(list.exportNo);
      stopped = undefined;
      if (!disclosure.aborted && link?.fileId === fileId) secret = linkSecret;
    } finally {
      if (secret !== linkSecret) linkSecret.fill(0);
    }
  }

  shareButton.addEventListener("click", () => {
    const list = drawn;
    if (!list) return;
    void act(async (signal) => {
      try {
        await share(list, signal);
      } catch (error) {
        if (wasCancelled(error)) throw new PageNotice(t.t("delivery.cancelled"));
        throw new PageNotice(`${t.t("delivery.share.stopped")}\n${errorMessage(error, t)}`);
      }
    }).then((done) => {
      if (!done || !sharedOpenings.has(list.exportNo) || !secret) return;
      // The result: the link, read out with what to do with it.
      status("");
      linkField.focus();
    });
  });

  copyButton.addEventListener("click", () => {
    void act(async () => {
      linkField.select();
      await copyField(linkField, t);
    });
  });

  showButton.addEventListener("click", () => {
    void act(async (signal) => {
      const opened = await openAuthorLink(link!, await access.unlockAccount());
      if (!signal.aborted) secret = opened;
      else opened.fill(0);
    }).then((done) => done && secret && linkField.focus());
  });

  for (const [control, request] of [
    [extendButton, () => requests.post<LinkAnswer>(`${path}/extend`, {})],
    [deleteButton, () => requests.del<LinkAnswer>(path)],
  ] as const)
    control.addEventListener("click", () => {
      void act(async () => {
        updateLink((await request()).sharedList);
      }).then((done) => done && status(t.t("manage.done"), "ok"));
    });

  refresh();
  return (list) => {
    drawn = list;
    refresh();
  };
}

window.addEventListener(
  "petitions:shared-list",
  (event) => {
    const showDrawn = mountLinkPanel((event as CustomEvent<ShareAccess>).detail);
    window.addEventListener("petitions:drawn-list", (drawn) =>
      // An event made with no detail carries null.
      showDrawn((drawn as CustomEvent<DrawnFile | null>).detail ?? undefined),
    );
  },
  { once: true },
);
