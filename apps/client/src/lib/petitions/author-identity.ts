// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Author first-signatures never reuse the identity admitted for anonymous signing. */
import { randomBytes, toBase64Url, type Keyring } from "@petitions/crypto";

export function ensureAuthorIdentity(keyring: Keyring): string {
  keyring.authorIdentitySecret ??= toBase64Url(randomBytes(32));
  return keyring.authorIdentitySecret;
}
