// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The server secret box: one 32-byte SERVER_SECRET, from which HKDF derives separate keys for sealing (AES-256-GCM,
 * AAD = context) and for MACs (HMAC-SHA-256, one key per context). The secret never leaves the process.
 */
import {
  additionalData,
  aeadDecrypt,
  aeadEncrypt,
  fromBase64Url,
  hkdfSha256,
  hmacSha256,
} from "@petitions/crypto/primitives";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import type { SecretBox } from "@petitions/core";

const SALT = "petitions/server-secret/v1";

/** A server secret as base64url text; surrounding whitespace (a pasted or file-read value) is ignored. */
export const decodeServerSecret = (text: string | undefined) => (text?.trim() ? fromBase64Url(text.trim()) : undefined);

/** A secret box over `serverSecret`. Throws a `RangeError` when the secret is shorter than 32 bytes. */
export async function createSecretBox(
  serverSecret: Uint8Array,
): Promise<SecretBox & { deriveSubkey(info: string): Promise<Uint8Array> }> {
  if (serverSecret.length < 32) throw new RangeError("SERVER_SECRET must be at least 32 bytes");
  const sealKey = await hkdfSha256(serverSecret, SALT, "seal");
  const macKeys = new Map<string, Uint8Array>();
  const deriveSubkey = (info: string) => hkdfSha256(serverSecret, SALT, info);
  const open = (sealed: Uint8Array, context: string) => aeadDecrypt(sealKey, sealed, additionalData(SALT, context));
  return {
    deriveSubkey,
    seal: (plaintext, context) => aeadEncrypt(sealKey, plaintext, additionalData(SALT, context)),
    open,
    async blindSign(sealedKey, context, blinded) {
      const pkcs8 = await open(sealedKey, context);
      try {
        return await blindSignTicket(pkcs8, blinded);
      } finally {
        pkcs8.fill(0);
      }
    },
    async mac(context, data) {
      let key = macKeys.get(context);
      if (!key) {
        key = await deriveSubkey(`mac:${context}`);
        macKeys.set(context, key);
      }
      return hmacSha256(key, data);
    },
  };
}
