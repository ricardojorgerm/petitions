// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What this browser knows of its own session with the site: the time the site said it ends. The session cookie cannot
 * be read here and outlives a tab's unlock, so this mark is how the header still says "my account" then, and how the
 * account page offers to sign out. One timestamp in localStorage, shared by the tabs and never sent.
 */
const MARK = "petitions-session";

/**
 * After a response that started a session, with the end time the site gave (an ISO time); with `null`, after
 * a sign-out or the site's answer that there is no session. Tells the page's header (`petitions-account`,
 * read by the server's static/theme.js). Storage that refuses is the same as no mark.
 */
export function markSession(expiresAt: string | null): void {
  try {
    if (expiresAt === null) localStorage.removeItem(MARK);
    else localStorage.setItem(MARK, String(Date.parse(expiresAt)));
    document.dispatchEvent(new Event("petitions-account"));
  } catch {
    // No storage, or no page to tell.
  }
}

/** Whether the mark this browser keeps says it holds a session that has not run out; the site is not asked. */
export function hasUnexpiredSessionMark(now = Date.now()): boolean {
  try {
    return Number(localStorage.getItem(MARK)) > now;
  } catch {
    return false;
  }
}
