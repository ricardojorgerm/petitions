// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The author's public profile on step 4: shown when it exists, created here when it does not. */
import { ApiError, get, put } from "../../lib/site/api.ts";
import { byId, replaceWithMarkup, show } from "../../lib/site/dom.ts";
import { authorIdentityView, type AuthorIdentity } from "@petitions/rendering";
import { loadPageScript } from "../../lib/site/page-script.ts";
import { announceOwnProfile } from "../../lib/site/identity-extension.ts";
import { type Profile, value, report, t, session, editor } from "./context.ts";

/** The profile part of the account (`/api/account`). */
export type AccountProfile = { profile: Profile | null; identity?: AuthorIdentity | null };

export async function loadProfile(): Promise<void> {
  showProfile(await get<AccountProfile>("/api/account"));
}
export function showProfile(info: AccountProfile): void {
  session.profile = info.profile;
  session.identity = info.identity ?? null;
  session.profileLoaded = true;
  renderProfileStep();
  if (session.profile) announceOwnProfile(session.profile.handle);
  void loadPageScript("extensions-script");
}
export function renderProfileStep(): void {
  document.dispatchEvent(
    new CustomEvent("identity:editor-ready", {
      detail: {
        slot: document.querySelector('[data-identity-slot="profile-create"]'),
        hasProfile: Boolean(session.profile),
        editable: session.profileLoaded && !session.profile && !editor.draft?.pending,
        saveProfile: ensureProfile,
      },
    }),
  );
  show(byId("profile-selected"), session.profileLoaded && Boolean(session.profile));
  show(byId("profile-new"), session.profileLoaded && !session.profile);
  for (const control of byId("profile-new").querySelectorAll<HTMLInputElement>("input,textarea"))
    control.disabled = !session.profileLoaded || Boolean(session.profile) || Boolean(editor.draft?.pending);
  if (session.profile)
    replaceWithMarkup(
      byId("profile-card"),
      authorIdentityView(
        t,
        session.identity ?? { name: session.profile.displayName, status: "unverified", handle: session.profile.handle },
      ).value,
    );
}
/** Creates the profile from step 4 when the account has none. False keeps the author on step 4. */
export async function ensureProfile(): Promise<boolean> {
  // The first load may have failed while offline; the review needs the profile, so ask once more.
  if (!session.profileLoaded) await loadProfile().catch(report);
  if (session.profile) return true;
  if (!session.profileLoaded) return false;
  const next = {
    handle: value("author-handle").trim(),
    displayName: value("author-name").trim(),
    bio: byId<HTMLTextAreaElement>("author-description").value.trim(),
    website: "",
    contact: value("author-contact").trim(),
    contactRelay: false,
  };
  try {
    await put("/api/account/profile", next);
  } catch (e) {
    if (e instanceof ApiError && e.code === "slug-taken") {
      const handle = byId<HTMLInputElement>("author-handle");
      handle.setCustomValidity(t.t("create.profile.handleTaken"));
      handle.reportValidity();
      handle.setCustomValidity("");
    } else report(e);
    return false;
  }
  await loadProfile();
  document.dispatchEvent(new CustomEvent("identity:profile-saved"));
  return true;
}
