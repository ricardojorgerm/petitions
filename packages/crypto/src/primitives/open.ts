// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What only the holder of a form's private key calls: making the key and opening records. The browser client alone imports it. */
export { generateKeyPair, keysMatch, openBytes, openRecord } from "@petitions/sealed-forms/open";
