// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Public URL and QR download work without JS; clipboard is an enhancement. */
import { formatMessages } from "@petitions/core/i18n";
import { loadPageData, type BasePageData } from "../lib/site/page.ts";
import { bindSharing } from "../lib/sharing/sharing.ts";
import { startPetitionMotion } from "../lib/petitions/motion.ts";
import { isAuthored } from "../lib/account/authored.ts";
import { loadPageScript } from "../lib/site/page-script.ts";
import { shareOrElse } from "../lib/site/dom.ts";
const data = loadPageData<BasePageData & { petitionId?: string }>();
const t = formatMessages(data.locale, data.messages);
bindSharing(t);
if (data.petitionId && isAuthored(data.petitionId)) void loadPageScript("author-tools-script");

startPetitionMotion();

// On a phone the Sign bar stays at the foot of the screen, except while the support panel's own Sign
// button is in view: one Sign action on screen at a time.
const topSign = document.querySelector(".petition-top-action > .button");
const signBar = document.querySelector<HTMLElement>(".sign-bar");
if (topSign && signBar && "IntersectionObserver" in window) {
  new IntersectionObserver(([entry]) => signBar.classList.toggle("covered", Boolean(entry?.isIntersecting))).observe(
    topSign,
  );
}

// Each news item owns its actions and fallback; petition sharing is never mutated.
for (const button of document.querySelectorAll<HTMLButtonElement>(".update-share")) {
  const article = button.closest<HTMLElement>(".public-update")!;
  const copy = article.querySelector<HTMLButtonElement>(".update-copy")!;
  const notice = article.querySelector<HTMLElement>(".update-share-status")!;
  const fallback = article.querySelector<HTMLTextAreaElement>(".update-share-message")!;
  const url = new URL(location.href);
  url.search = "";
  url.hash = article.id;
  const title = button.dataset["updateTitle"] ?? "";
  const message = `${title}\n${t.t("share.newsInvitation")}\n${url.href}`;
  button.classList.remove("hidden");
  copy.classList.remove("hidden");
  const showFallback = () => {
    fallback.hidden = false;
    fallback.value = message;
    fallback.focus({ preventScroll: true });
    fallback.select();
    notice.textContent = t.t("share.copyManual");
  };
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(url.href);
      notice.textContent = t.t("share.copied");
    } catch {
      showFallback();
      fallback.value = url.href;
      fallback.select();
    }
  });
  button.addEventListener("click", () =>
    shareOrElse({ title, text: `${title}\n${t.t("share.newsInvitation")}`, url: url.href }, showFallback),
  );
}
function openLinkedUpdate(): void {
  if (!/^#update-\d+$/.test(location.hash)) return;
  const update = document.getElementById(location.hash.slice(1));
  const older = update?.closest<HTMLDetailsElement>("details");
  if (older) {
    older.open = true;
    update?.scrollIntoView();
  }
}
openLinkedUpdate();
window.addEventListener("hashchange", openLinkedUpdate);
