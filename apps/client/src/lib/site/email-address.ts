// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The browser's rough check of a typed email address, shared by the pages that ask for one. */

/** Whether a typed address has an email's shape: checked before any request; the site checks it properly. */
export const looksLikeEmailAddress = (email: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
