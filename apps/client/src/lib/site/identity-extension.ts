// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Page hooks for an optional identity module (docs/plugin-guide.md). The host never learns what a module
 * does; it only says, on pages that already know, which profile belongs to the viewer.
 */
/** Only where the page already knows the viewer: the account page, the editor and the author's own petition. */
export function announceOwnProfile(handle: string): void {
  document.documentElement.dataset["ownProfile"] = handle;
  document.dispatchEvent(new CustomEvent("identity:own-profile", { detail: { handle } }));
}
