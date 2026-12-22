// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Where the site keeps shared lists, the page loads the share script once a list is drawn or when the petition has a
 * link, and hands it, in memory, its translator and requests, the link, the account and each list drawn.
 */
import { randomBytes } from "@petitions/crypto";
import { cachedUnlocked } from "../../lib/account/index.ts";
import { del, errorMessage, post, put } from "../../lib/site/api.ts";
import { status } from "../../lib/site/dom.ts";
import { loadPageScript } from "../../lib/site/page-script.ts";
import type { DrawnFile, ShareAccess } from "../shared-list.ts";
import { authorDetails, authorDetailsReady, passkeyUnlocking, t } from "./context.ts";

const offered = document.getElementById("shared-list") !== null;
let loaded: Promise<void> | undefined;

/** The share script, loaded once and handed what it needs; none where the site keeps no shared lists. */
function shareScript(): Promise<void> | undefined {
  if (!offered) return undefined;
  loaded ??= loadPageScript("shared-list-script").then(
    () => {
      const access: ShareAccess = {
        t,
        requests: { post, put, del },
        link: authorDetails().sharedList,
        unlockAccount: async () => (await cachedUnlocked()) ?? (await passkeyUnlocking(randomBytes(32))).unlocked,
      };
      window.dispatchEvent(new CustomEvent("petitions:shared-list", { detail: access }));
    },
    (error: unknown) => {
      // The next list drawn tries again.
      loaded = undefined;
      status(errorMessage(error, t), "error");
    },
  );
  return loaded;
}

/** Tells the share script which list is laid out now, or that none is. */
export function offerSharing(list: DrawnFile | undefined): void {
  // Without the script there is no drawn list to forget.
  const ready = list ? shareScript() : loaded;
  void ready?.then(() => window.dispatchEvent(new CustomEvent("petitions:drawn-list", { detail: list })));
}

export function forgetSharingLink(): void {
  window.dispatchEvent(new Event("petitions:forget-shared-link"));
}

// A failure to load the author's details is already shown.
authorDetailsReady.then(
  () => {
    if (authorDetails().sharedList) void shareScript();
  },
  () => undefined,
);
