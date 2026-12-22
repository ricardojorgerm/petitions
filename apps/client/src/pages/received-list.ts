// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A shared list's recipient page. The link's secret comes from the address, which forgets it at once, and is never
 * sent: from it come the file's name at the site and its key. The press counts one download and saves the list as it
 * arrives, each page only once it passed its checks (lib/delivery/saving.ts). Nothing is kept on the device.
 */
import { formatMessages } from "@petitions/core/i18n";
import { partCount, unlockedBytes } from "@petitions/core/shared-lists";
import { fromBase64Url } from "@petitions/crypto";
import { readRasterPdf } from "../delivery/raster-pdf.ts";
import { savePdf } from "../lib/delivery/saving.ts";
import { sharedFileId, unlockFile } from "../lib/delivery/shared-file.ts";
import {
  ApiError,
  CodedError,
  errorCode,
  errorMessage,
  fetchTransport,
  PageNotice,
  retryOnCode,
} from "../lib/site/api.ts";
import { byId, focusSection, status, wasCancelled, withBusy } from "../lib/site/dom.ts";
import { loadPageData } from "../lib/site/page.ts";
import { answerWork } from "../lib/site/work.ts";

/** Tries of one part over a connection that drops, before the download stops. */
const PART_TRIES = 3;
/** A part of 8 MiB may take this long to arrive: about 256 kbit/s. */
const PART_TIMEOUT_MS = 5 * 60_000;

const { locale, messages } = loadPageData();
const t = formatMessages(locale, messages);
/** A file's size in megabytes, as the note says it: one decimal, rounded up. */
const megabytes = (bytes: number): number => Math.ceil(bytes / 100_000) / 10;
const button = byId<HTMLButtonElement>("save-list");

/** Same-page links (such as the language switch) carry the fragment into the next page load. */
function takeSecret(): Uint8Array {
  const { hash, origin, pathname, search } = location;
  const cleanAddress = () => history.replaceState(history.state, "", pathname + search);
  if (hash) cleanAddress();
  if (!/^#[\w-]{21}[AQgw]$/.test(hash)) throw new PageNotice(t.t("error.not-found.shared-list"));
  for (const anchor of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    if (anchor.origin === origin && anchor.pathname === pathname && !anchor.hash) anchor.hash = hash;
  }
  // Choosing the current language can navigate to the fragment without loading a new page.
  window.addEventListener("hashchange", () => {
    if (location.hash === hash) cleanAddress();
  });
  return fromBase64Url(hash.slice(1));
}

/** One part of the locked file, whole: a refusal in the site's words, a dropped connection as "network". */
async function lockedPart(path: string, token: string, cancel: AbortSignal): Promise<Uint8Array> {
  try {
    const response = await fetch(path, {
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.any([cancel, AbortSignal.timeout(PART_TIMEOUT_MS)]),
      headers: { "X-List-Token": token },
    });
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
    const refusal = (await response.json().catch(() => undefined)) as { error?: string; message?: string } | undefined;
    throw new ApiError(refusal?.error ?? "generic", refusal?.message ?? "", response.status);
  } catch (error) {
    cancel.throwIfAborted();
    if (error instanceof ApiError) throw error;
    throw new CodedError("network");
  }
}

/** The locked file's parts as they arrive, each tried again over a connection that drops. */
async function* lockedParts(
  link: string,
  bytes: number,
  token: string,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const total = partCount(bytes);
  for (let n = 1; n <= total; n++) {
    status(t.t("delivery.received.saving", { done: n - 1, total }));
    yield await retryOnCode(["network"], PART_TRIES, () => lockedPart(`${link}/parts/${n}`, token, signal));
  }
}

/** A request without the cookie, as the site's pages make them (`api.ts`): this page is no one's. */
const ask = (path: string, init: { method: string; body?: unknown; work?: string }) =>
  fetchTransport.request(path, { ...init, anonymous: true });

/** Says a failure, with attention moved to it. */
function failed(error: unknown): void {
  status(wasCancelled(error) ? t.t("delivery.cancelled") : errorMessage(error, t), "error");
  focusSection(byId("status"));
}

/** Shows the link's list and offers to save it, with the press's proof of work solved while the person reads. */
async function offer(): Promise<void> {
  const secret = takeSecret();
  const fileId = await sharedFileId(secret);
  const link = `/api/shared/${fileId}`;
  const { bytes, challenge } = (await ask(link, { method: "GET" })) as { bytes: number; challenge: string };
  byId("received-note").textContent = t.t("delivery.received.note", { size: megabytes(unlockedBytes(bytes)) });
  // A solver that could not load is loaded again by the press's refusal.
  let work: Promise<string | undefined> | undefined = answerWork(challenge).catch(() => undefined);
  /** The press's token: saving again within its hours counts no other download. */
  let token: string | undefined;
  button.disabled = false;
  button.addEventListener("click", () => {
    void withBusy(button, async () => {
      try {
        if (!token) {
          const solved = await work;
          work = undefined;
          const press = (retry: number) =>
            ask(`${link}/download`, { method: "POST", body: {}, ...(solved && !retry ? { work: solved } : {}) });
          token = ((await retryOnCode(["work-needed"], solved ? 2 : 1, press)) as { token: string }).token;
        }
        await savePdf(t.t("delivery.received.file"), (signal) =>
          readRasterPdf(unlockFile(lockedParts(link, bytes, token!, signal), secret), signal),
        );
        status(t.t("delivery.received.saved"), "ok");
      } catch (error) {
        if (errorCode(error) === "resume-token-invalid") token = undefined;
        failed(error);
      }
    });
  });
}

void offer().catch(failed);
