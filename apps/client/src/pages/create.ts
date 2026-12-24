// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Private checkpoints, task steps and atomic author-signature publication. */
import { addDays } from "@petitions/core/dates";
import { makeCodesCopyable } from "../lib/account/recovery-code.ts";
import { loadDevicePrivacy } from "../lib/site/load-device-privacy.ts";
import { ApiError, errorMessage, get, PageNotice } from "../lib/site/api.ts";
import { byId, isPlainClick, show, status, withBusy, focusSection } from "../lib/site/dom.ts";
import {
  accountInThisBrowser,
  cachedUnlocked,
  createAccount,
  forgetUnlocked,
  makeNewRecoveryCode,
  signIn,
  type UnlockedAccount,
} from "../lib/account/index.ts";
import { DraftStore } from "../lib/petitions/drafts.ts";
import { checkRecord } from "../lib/signing/record-form.ts";
import { value, report, slugify, data, t, session, editor } from "./create/context.ts";
import { updateAutomaticSlug, checkSlug, slugTyped } from "./create/slug.ts";
import {
  renderGoalSteps,
  stopGoalAnimation,
  restartGoalAnimation,
  wireGoalAnimation,
} from "./create/goal-animation.ts";
import { signerFields, newDraft, milestones } from "./create/document.ts";
import { renderProfileStep, showProfile, type AccountProfile } from "./create/profile.ts";
import {
  collectDraftFromForm,
  onDraftFormChanged,
  schedule,
  persistForPublish,
  persist,
  structural,
  offerUndo,
  updateFields,
} from "./create/draft-form.ts";
import { addTranslation, refreshTranslationLanguages, syncTranslations } from "./create/translations.ts";
import { addSection, addCustomField } from "./create/sections.ts";
import { applyDraftToEditor, setEditorLocked } from "./create/apply-draft.ts";
import { renderPagePreview } from "./create/preview.ts";
import { goToEditorStep } from "./create/steps.ts";
import { selectDraft, showDraftPicker } from "./create/draft-picker.ts";
import { publish } from "./create/publish.ts";

loadDevicePrivacy();

wireGoalAnimation();
setInterval(() => {
  const minutes = Math.floor((Date.now() - editor.savedAt) / 60_000);
  if (editor.savedAt && minutes >= 1) byId("draft-status").textContent = t.t("create.draftSavedAgo", { minutes });
}, 30_000);
document.addEventListener("identity-extension:ready", () => renderProfileStep());
makeCodesCopyable();
byId("author-name").addEventListener("input", () => {
  const handle = byId<HTMLInputElement>("author-handle");
  if (!handle.dataset["edited"]) handle.value = slugify(value("author-name")).slice(0, 40);
});
byId("author-handle").addEventListener("input", (event) => {
  (event.target as HTMLInputElement).dataset["edited"] = "true";
});
async function initializeAuthorEditor(account: UnlockedAccount, code?: string): Promise<void> {
  session.unlocked = account;
  editor.store = new DraftStore(account, { quietHours: data.identifiedWindowHours });
  show(byId("signed-out"), false);
  show(byId("prepare-account"));
  // A new account's code is shown before anything else is asked: it is the one moment it can be.
  if (code) {
    byId("recovery-code").textContent = code;
    show(byId("recovery-box"));
  }
  type AccountInfo = AccountProfile & { hasRecovery: boolean; accountId: string; createdToday?: boolean };
  // Offline, the account is not read: it is taken to have its recovery code, and the profile waits for step 4.
  const info = await get<AccountInfo>("/api/account").catch((e) => {
    if (e instanceof ApiError && e.code === "network") return undefined;
    throw e;
  });
  if (!info) status(t.t("create.local"), "warn");
  else if (info.accountId !== account.accountId) throw new PageNotice(t.t("account.locked"));
  else showProfile(info);
  const hasRecovery = info?.hasRecovery ?? true;
  show(byId("recovery-needed"), !hasRecovery);
  // The code is on the page while the account is read: the box may already be ticked.
  byId<HTMLButtonElement>("begin").disabled =
    !hasRecovery || (!!code && !byId<HTMLInputElement>("recovery-saved").checked);
  // An author needs a way back into the account: an account made before today, whose code was not shown just now, is
  // asked (folded) whether it still has it. A new account has just seen its code. Not when offline: nothing to go by.
  show(byId("recovery-reminder"), info?.createdToday === false && info.hasRecovery && !code);
  // Signed in to an account that already has its recovery code: straight to the drafts, no extra step.
  if (hasRecovery && !code) {
    await showDraftPicker(true);
    show(byId("preparation"), false);
  }
}
byId("sign-in").addEventListener(
  "click",
  () =>
    void signIn(data.rpId)
      .then((a) => initializeAuthorEditor(a))
      .catch(report),
);
byId("create-account").addEventListener(
  "click",
  () =>
    void (async () => {
      if ((await accountInThisBrowser()) && !confirm(t.t("account.createAnother"))) return;
      const a = await createAccount();
      await initializeAuthorEditor(a.unlocked, a.recoveryCode);
      // As wherever an account is made: without PRF, saved data stays on this device and the recovery code.
      if (!a.unlocked.prfWrapped) status(t.t("auth.noPrf"), "warn");
    })().catch(report),
);
/** A new recovery code in `box`; held until the answer, or a second click would write a second code over the first. */
async function showNewRecoveryCode(button: HTMLButtonElement, code: HTMLElement, box: HTMLElement): Promise<void> {
  await withBusy(button, async () => {
    code.textContent = await makeNewRecoveryCode(session.unlocked!, data.rpId);
    show(box);
  });
}
byId("prepare-recovery").addEventListener(
  "click",
  () =>
    void (async () => {
      await showNewRecoveryCode(
        byId<HTMLButtonElement>("prepare-recovery"),
        byId("recovery-code"),
        byId("recovery-box"),
      );
      show(byId("recovery-needed"), false);
    })().catch(report),
);
byId("reminder-new-recovery").addEventListener(
  "click",
  () =>
    void (async () => {
      await showNewRecoveryCode(
        byId<HTMLButtonElement>("reminder-new-recovery"),
        byId("reminder-recovery-code"),
        byId("reminder-recovery-box"),
      );
      show(byId("reminder-new-recovery"), false);
    })().catch(report),
);
byId("recovery-saved").addEventListener("change", () => {
  byId<HTMLButtonElement>("begin").disabled = !byId<HTMLInputElement>("recovery-saved").checked;
});
byId("begin").addEventListener(
  "click",
  () =>
    void showDraftPicker(true)
      .then(() => {
        show(byId("preparation"), false);
      })
      .catch(report),
);
byId("new-draft").addEventListener(
  "click",
  () =>
    void (async () => {
      if (editor.draft) {
        await persist({ waitFor: "checkpoint" }).catch(() => undefined);
        if (!editor.localSaved) throw new PageNotice(t.t("create.unsaved"));
      }
      await selectDraft(await newDraft());
    })().catch(report),
);
/** Held together: no other draft opens while one is being published. */
const draftControls = ["publish", "choose-draft", "copy-draft"].map((id) => byId<HTMLButtonElement>(id));
async function saveAsSeparateDraft(): Promise<void> {
  if (editor.draft?.pending) return;
  const draftValues = collectDraftFromForm();
  const fresh = await newDraft();
  await selectDraft({
    ...draftValues,
    petitionId: fresh.petitionId,
    privateKey: fresh.privateKey,
    publicKey: fresh.publicKey,
  });
  await persist();
}
byId("copy-draft").addEventListener("click", () => void withBusy(draftControls, saveAsSeparateDraft).catch(report));
byId("add-section").addEventListener("click", () =>
  structural(() => {
    addSection();
    syncTranslations();
  }),
);
byId("add-translation").addEventListener("click", () =>
  structural(() => {
    const language = value("translation-language");
    if (!language || language === value("locale") || collectDraftFromForm().translations?.[language]) return;
    addTranslation(language);
    byId("translations").lastElementChild?.querySelector<HTMLInputElement>(".translation-title")?.focus();
  }),
);
document.getElementById("add-custom")?.addEventListener("click", () => structural(() => addCustomField()));
byId("editor").addEventListener("input", (event) => {
  const id = (event.target as HTMLElement).id;
  if (id === "translation-language") return;
  if (id === "title") updateAutomaticSlug();
  if (id === "slug") slugTyped();
  if (id === "locale") refreshTranslationLanguages();
  onDraftFormChanged();
  if (id === "milestones") renderGoalSteps(milestones(collectDraftFromForm()));
  clearFixedError(event.target);
});
/** Once a flagged field is filled in, its message and its line in the summary go, so no error outlives its cause. */
function clearFixedError(target: EventTarget | null): void {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
  if (target.getAttribute("aria-invalid") !== "true" || !target.checkValidity()) return;
  target.setAttribute("aria-invalid", "false");
  document.getElementById(`${target.id}-error`)?.remove();
  target.setAttribute(
    "aria-describedby",
    (target.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .filter((v) => v && !v.endsWith("-error"))
      .join(" "),
  );
  const summary = byId("editor-errors");
  summary
    .querySelector(`a[href="#${CSS.escape(target.id)}"]`)
    ?.closest("li")
    ?.remove();
  if (!summary.querySelector("li")) summary.replaceChildren();
}
byId("author-fields").addEventListener("recordtypechange", () =>
  checkRecord(signerFields(collectDraftFromForm()), t, "author", false),
);
byId("editor").addEventListener("change", (event) => {
  const el = event.target as HTMLInputElement;
  if (el.name === "field" || el.name === "required" || el.closest("[data-custom],area-config,address-config")) {
    updateFields();
    onDraftFormChanged();
  }
});
byId("undo").addEventListener("click", () => {
  const draftValues = editor.undoable;
  if (!draftValues || !editor.draft || editor.draft.pending) return;
  offerUndo(null);
  applyDraftToEditor(draftValues);
  editor.localSaved = false;
  schedule();
});
byId("save-draft").addEventListener("click", () => void persist().catch(report));
byId("editor-back").addEventListener("click", () => void goToEditorStep(editor.step - 1, false).catch(report));
byId("editor-next").addEventListener("click", () => void goToEditorStep(editor.step + 1).catch(report));
byId("to-sign").addEventListener("click", () => void goToEditorStep(6).catch(report));
byId("preview").addEventListener("click", async () => {
  const button = byId<HTMLButtonElement>("preview");
  await withBusy(button, async () => {
    const label = button.textContent;
    button.textContent = t.t("create.preparingReview");
    try {
      await goToEditorStep(5);
    } catch (error) {
      report(error);
    } finally {
      button.textContent = label;
    }
  });
});
byId("editor").addEventListener("submit", async (event) => {
  event.preventDefault();
  // Only the signing step publishes; Enter on the review goes on to it.
  if (editor.step < 6) {
    await goToEditorStep(editor.step + 1);
    return;
  }
  await withBusy(draftControls, async () => {
    try {
      await persistForPublish();
      await publish();
    } catch (e) {
      if (
        editor.draft?.pending &&
        (!editor.draft.pending.sent ||
          (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.code !== "already-published-differently"))
      ) {
        delete editor.draft.pending;
        setEditorLocked(false);
        await persist().catch(() => undefined);
      }
      if (e instanceof ApiError && e.code === "slug-taken") {
        await checkSlug(true);
        await goToEditorStep(2, false);
      }
      report(e);
      if (editor.draft?.pending) status(`${t.t("create.publishUnknown")} ${errorMessage(e, t)}`, "warn");
    }
  });
});
window.addEventListener("beforeunload", (event) => {
  if (!editor.localSaved && editor.draft) {
    event.preventDefault();
    event.returnValue = "";
  }
});
window.addEventListener("online", () => {
  if (editor.draft) void persist({ waitFor: "checkpoint" }).catch(() => undefined);
});
document.addEventListener("click", (event) => {
  const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
  if (link?.closest("#review-document nav, #live-preview-page nav") && link.lang) {
    event.preventDefault();
    editor.previewLanguage = link.lang;
    const url = new URL(location.href);
    url.searchParams.set("text", link.lang);
    window.history.replaceState(null, "", url);
    void (byId("live-preview").classList.contains("hidden") ? goToEditorStep(5, false) : renderPagePreview()).catch(
      report,
    );
    return;
  }
  if (!link || !editor.draft || (link.hash && link.pathname === location.pathname) || event.defaultPrevented) return;
  // Only a plain click that would leave this page waits for the save: a new tab or window, a download or
  // another target is the browser's to open, and this page stays.
  const targetsCurrentTab = !link.target || link.target === "_self";
  if (!isPlainClick(event) || !targetsCurrentTab || link.hasAttribute("download")) return;
  event.preventDefault();
  void persist({ waitFor: "checkpoint" })
    .catch(() => undefined)
    .then(() => {
      if (editor.localSaved) {
        const target = new URL(link.href);
        if (link.hasAttribute("hreflang")) {
          const current = new URL(location.href);
          current.searchParams.set("lang", target.searchParams.get("lang") ?? data.locale);
          location.assign(current.href);
        } else {
          if (target.origin === location.origin && target.pathname === "/ajuda") {
            try {
              sessionStorage.setItem("petitions-editor-help-next", location.pathname + location.search);
            } catch {
              /* optional navigation enhancement */
            }
          }
          location.assign(link.href);
        }
      } else status(t.t("create.unsaved"), "warn");
    });
});
byId<HTMLInputElement>("recipient").setAttribute("list", "recipient-suggestions");
byId<HTMLInputElement>("title").minLength = 5;
byId<HTMLInputElement>("closes-on").min = addDays(data.today, 1);
byId<HTMLInputElement>("closes-on").max = addDays(data.today, data.maxOpenDays);
void cachedUnlocked()
  .then(async (a) => {
    // A sign-in that finished first is kept.
    if (!a || session.unlocked) return;
    try {
      await initializeAuthorEditor(a);
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "session-needed")) throw error;
      // As on the account page: a tab unlocked on a signing page (which sends nothing identified) has no
      // session here. That is not an error: the page starts from signing in, with nothing half shown.
      await forgetUnlocked();
      session.unlocked = undefined;
      editor.store = undefined;
      show(byId("prepare-account"), false);
      show(byId("signed-out"));
      status("");
    }
  })
  .catch(report);

// Cache only the public editor shell; all draft content stays in the encrypted store.
if ("serviceWorker" in navigator && data.offline)
  void navigator.serviceWorker
    .register(`/static/build/${data.offline}`, { scope: "/criar" })
    .then(() => navigator.serviceWorker.ready)
    .then((registration) => {
      const files = document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>("script[src],link[rel=stylesheet]");
      const urls = ["/criar", ...Array.from(files, (file) => ("src" in file ? file.src : file.href))];
      registration.active?.postMessage(urls);
    })
    .catch(() => undefined);

byId("choose-draft").addEventListener(
  "click",
  () =>
    void withBusy(draftControls, async () => {
      await persist({ waitFor: "checkpoint" });
      const url = new URL(location.href);
      url.searchParams.delete("draft");
      url.searchParams.delete("step");
      window.history.replaceState(null, "", url);
      closePagePreview();
      await showDraftPicker();
    }).catch(report),
);

// Switching modes never reapplies the draft or changes the editor step.
let editorScroll = 0;
byId("open-preview").addEventListener("click", async () => {
  const button = byId<HTMLButtonElement>("open-preview");
  await withBusy(button, async () => {
    try {
      // Wait for the encrypted local checkpoint, allowing preview while offline.
      await persist({ waitFor: "checkpoint" });
      await renderPagePreview();
      editorScroll = window.scrollY;
      stopGoalAnimation();
      show(byId("editor"), false);
      show(byId("live-preview"));
      show(button, false);
      show(byId("close-preview"));
      button.setAttribute("aria-expanded", "true");
      focusSection(byId("live-preview-title"), byId("editor-workspace"));
    } catch (error) {
      report(error);
    }
  });
});
function closePagePreview(): void {
  if (byId("live-preview").classList.contains("hidden")) return;
  show(byId("live-preview"), false);
  show(byId("editor"));
  if (editor.step === 2) restartGoalAnimation();
  show(byId("close-preview"), false);
  show(byId("open-preview"));
  byId("open-preview").setAttribute("aria-expanded", "false");
  byId("open-preview").focus({ preventScroll: true });
  window.scrollTo({ top: editorScroll, behavior: "instant" });
}
byId("close-preview").addEventListener("click", closePagePreview);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closePagePreview();
});

const addressPrefix = `${new URL(data.origin).host}/`;
byId("slug-prefix").textContent = addressPrefix;
byId("slug-completion-help").textContent = t.t("create.slug.completion", { prefix: addressPrefix });
