// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Account page, in three tasks: Activity (my signatures and petitions, each with a local check against public data),
 * My details (saved details and the public profile, shown and edited on request) and Security (passkeys, recovery
 * code, sync, delete everything).
 */
import { makeCodesCopyable } from "../lib/account/recovery-code.ts";
import { signalAccount } from "../lib/account/webauthn.ts";
import { useAllDeviceTables } from "./all-device-tables.ts";
import { guardPrivatePage, startPrivacyCleanup } from "../lib/site/retention.ts";
import { ApiError, del, get } from "../lib/site/api.ts";
import { byId, hide, withBusy, show, status } from "../lib/site/dom.ts";
import { isBoolean, shaped } from "../lib/site/device-tables.ts";
import { markSession, hasUnexpiredSessionMark } from "../lib/site/session-mark.ts";
import { migrateIfDue } from "../lib/membership/renewal.ts";
import { collectAllowance } from "../lib/membership/allowance.ts";
import {
  addThisDevice,
  cachedUnlocked,
  forgetUnlocked,
  makeNewRecoveryCode,
  recoverWithCode,
  signIn,
  signOut,
  withStepUp,
  type UnlockedAccount,
  forgetOnDevice,
} from "../lib/account/index.ts";
import { readVault } from "../lib/account/vault.ts";
import { checkIn, lastBackup, syncReceipts } from "../lib/signing/state.ts";
import {
  data,
  t,
  report,
  unlocked,
  hasFreshPasskeyAssertion,
  revealedOnDevice,
  setUnlocked,
  markFresh,
  setLastAccountInfo,
  readAccountDataWithCache,
  accountInfoView,
  passkeyNamesView,
  PASSKEY_NAMES,
  type AccountInfo,
  type AccountPage,
} from "./account/context.ts";
import { renderPasskeys } from "./account/passkeys.ts";
import { renderSaved, wireSavedDetails } from "./account/saved-details.ts";
import { renderProfile, wireProfile } from "./account/profile.ts";
import { renderReceipts } from "./account/receipts.ts";
import { renderPetitions } from "./account/petitions.ts";
import { renderActiveAccountTask, navigation, ordinaryTasks, switchTasksInPlace } from "./account/tasks.ts";
import { loadPageScript } from "../lib/site/page-script.ts";

// Every table here, not in the shared sweep script: deleting the account must reach every kind of record.
useAllDeviceTables();
guardPrivatePage();
startPrivacyCleanup();
makeCodesCopyable();

function showRecovery(code: string): void {
  location.hash = "recovery";
  byId("recovery-code").textContent = code;
  show(byId("recovery-box"));
}

async function showUnlockedAccount(next: UnlockedAccount, message = t.t("auth.signedIn")): Promise<void> {
  setUnlocked(next);
  hide(byId("saved-form"));
  hide(byId("signed-out"));
  show(byId("signed-in"));
  show(byId("sign-out"));
  status(next.prfWrapped ? message : `${message} ${t.t("auth.noPrf")}`, next.prfWrapped ? "ok" : "warn");
  // Opening the page on an account this tab already holds asks the site nothing; a sign-in here does.
  await refresh(hasFreshPasskeyAssertion);
  renderActiveAccountTask();
  // The weekly tickets are collected in the background, anonymously, whenever the account is open here.
  void collectAllowance(next, data).catch(() => undefined);
  // During a group renewal, this identity moves into the new group by itself, in the background:
  // here, never on a page that signs.
  void migrateIfDue(next.keyring.identitySecret).catch(() => undefined);
}

async function refresh(fromSite = true): Promise<void> {
  if (!unlocked) return;
  const info = await readAccountDataWithCache(
    "account-info",
    () => get<AccountInfo>("/api/account"),
    fromSite,
    accountInfoView,
  );
  // A failed read is shown as no names but never kept as the account's view: the last good copy stays.
  const names = await readAccountDataWithCache(
    "passkey-names",
    async () => (await readVault(unlocked!, PASSKEY_NAMES)) ?? {},
    fromSite,
    passkeyNamesView,
  ).catch(() => ({}));
  renderPasskeys(info, names, page);
  renderProfile(info.profile);
  void loadPageScript("extensions-script").catch(() => undefined);
  setLastAccountInfo(info);
  if (fromSite && info.userHandle)
    void signalAccount(
      data.rpId,
      info.userHandle,
      info.identity?.status === "verified" ? info.identity.name : info.profile?.displayName,
      info.credentials.map((credential) => credential.id),
    );
  await renderSaved(fromSite);
  await renderReceipts(page);
  await renderPetitions(info.petitions, fromSite);
  await loadAdministration(fromSite);
  await showBackup();
  // The check-in rides on this identified moment, once the device has been quiet since its last signature;
  // the signatures list took it already when it was shown from the site.
  if (fromSite && (revealedOnDevice || !hasFreshPasskeyAssertion))
    void checkIn(unlocked, data.identifiedWindowHours)
      .then(showBackup)
      .catch(() => undefined);
}

async function showBackup(): Promise<void> {
  const when = unlocked ? await lastBackup(unlocked).catch(() => undefined) : undefined;
  byId("backup-state").textContent = when
    ? t.t("account.backup.last", { day: t.day(new Date(when).toISOString().slice(0, 10)) })
    : t.t("account.backup.never");
}

let extraLoaded = false;
/** The administration section, as its own SRI-checked module, only for the administrator account. */
async function loadAdministration(fromSite: boolean): Promise<void> {
  if (extraLoaded || !document.getElementById("admin-script")) return;
  const role = await readAccountDataWithCache(
    "role",
    () => get<{ administrator: boolean; setupPending: boolean }>("/api/account/admin/status"),
    fromSite,
    (value) =>
      shaped<{ administrator: boolean; setupPending: boolean }>(value, {
        administrator: isBoolean,
        setupPending: isBoolean,
      }),
  ).catch(() => undefined);
  if (!role?.administrator && !role?.setupPending) return;
  extraLoaded = true;
  // The review tab hands out its sections as it draws, so the modules listen first.
  await loadPageScript("extensions-script").catch(() => undefined);
  await window.petitionsExtensions;
  // The administrator account opens on its own task (its module adds the menu link) and keeps Security.
  administrationFirst(true);
  if (!location.hash || location.hash === "#recover-account" || ordinaryTasks.includes(location.hash.slice(1)))
    history.replaceState(null, "", "#admin");
  renderActiveAccountTask();
  // A section that does not load (the network, a changed file) gives the ordinary tasks back, not an empty page.
  await loadPageScript("admin-script").catch(() => {
    extraLoaded = false;
    administrationFirst(false);
    if (location.hash.startsWith("#admin")) history.replaceState(null, "", location.pathname);
    renderActiveAccountTask();
  });
}

/** The administrator's task first, with Activity and Details out of the menu; or the ordinary tasks back. */
function administrationFirst(first: boolean): void {
  for (const name of ordinaryTasks)
    document.querySelector<HTMLAnchorElement>(`.account-menu a[href="#${name}"]`)!.hidden = first;
  navigation.defaultTask = first ? "admin" : "activity";
}

const page: AccountPage = { refresh, showUnlockedAccount, showBackup };

byId("sign-in").addEventListener("click", async () => {
  try {
    status(t.t("auth.waiting"));
    const account = await signIn(data.rpId);
    markFresh();
    await showUnlockedAccount(account);
  } catch (error) {
    report(error);
  }
});

byId("recover").addEventListener("click", async (event) => {
  // A second recovery would cancel the first, which then ends the session.
  await withBusy(event.currentTarget as HTMLButtonElement, async () => {
    try {
      const result = await recoverWithCode(byId<HTMLInputElement>("recovery-input").value, data.rpId);
      if (result === "invalid") {
        status(t.t("recovery.invalid"), "error");
        return;
      }
      byId<HTMLInputElement>("recovery-input").value = "";
      markFresh();
      await showUnlockedAccount(result.unlocked, t.t("recovery.newKey"));
      // The administrator finishes the handoff in its own section; everyone else sees the new code under Security.
      location.hash = navigation.defaultTask === "admin" ? "admin" : "security";
    } catch (error) {
      report(error);
    }
  });
});

byId("backup-now").addEventListener("click", async () => {
  if (!unlocked) return;
  try {
    // An explicit backup syncs receipts even during the quiet window.
    await syncReceipts(unlocked);
    await refresh(true);
    await showBackup();
    status(t.t("account.backup.done"), "ok");
  } catch (error) {
    report(error);
  }
});

byId("add-device").addEventListener("click", async () => {
  if (!unlocked) return;
  try {
    const added = await addThisDevice(unlocked, data.rpId);
    // When PRF was not returned at create(), one get() on the new passkey (and no other) completes the wrap.
    if (!added.prf) await signIn(data.rpId, [added.credentialId]);
    await refresh();
    status(t.t("account.passkeys.added"), "ok");
  } catch (error) {
    report(error);
  }
});

byId("new-recovery").addEventListener("click", async (event) => {
  const account = unlocked;
  if (!account) return;
  // With a recent sign-in no passkey is asked for: a second click would write a second code over the first.
  const button = event.currentTarget as HTMLButtonElement;
  await withBusy(button, async () => {
    try {
      showRecovery(await makeNewRecoveryCode(account, data.rpId));
    } catch (error) {
      report(error);
    }
  });
});

wireSavedDetails();
wireProfile(page);

byId("delete-account").addEventListener("click", async () => {
  // Permanent, and with a recent sign-in the site asks for no passkey here: the person is asked first.
  if (!confirm(t.t("account.deleteAll.hint"))) return;
  try {
    // The group entry stays until the next renewal: removing it here would join it to the account.
    await withStepUp(unlocked!, data.rpId, () => del("/api/account"));
    await forgetOnDevice(unlocked!.accountId, unlocked!);
    unlocked!.amk.fill(0);
    markSession(null);
    await forgetUnlocked();
    setUnlocked(undefined);
    hide(byId("signed-in"));
    hide(byId("sign-out"));
    show(byId("signed-out"));
    status(t.t("account.deleted"), "ok");
  } catch (error) {
    report(error);
  }
});

byId("sign-out").addEventListener("click", async () => {
  await signOut().catch(() => undefined);
  location.reload();
});

/**
 * No account is open in this tab, but the browser may still hold its session (it outlives a tab's unlock):
 * the page says so and offers to end it, so a shared computer is not left signed in unnoticed.
 */
function offerSignOut(): void {
  if (!hasUnexpiredSessionMark()) return;
  show(byId("sign-out"));
  status(t.t("account.sessionOpen"));
}

void (async () => {
  const cached = await cachedUnlocked();
  if (!cached) return offerSignOut();
  try {
    await showUnlockedAccount(cached, "");
    status("");
  } catch (error) {
    // Navigation aborts background reads. It must not revoke this tab's unlock on the next page.
    if (document.visibilityState === "hidden" || (error instanceof ApiError && error.code === "network")) return;
    await forgetUnlocked();
    hide(byId("signed-in"));
    show(byId("signed-out"));
    offerSignOut();
  }
})();

window.addEventListener("hashchange", () => renderActiveAccountTask(true));
switchTasksInPlace(document.querySelector<HTMLElement>(".account-menu")!);
renderActiveAccountTask();
