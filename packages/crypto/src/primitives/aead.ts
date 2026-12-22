// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * AES-256-GCM (NIST SP 800-38D) through WebCrypto, for every symmetric wrap. Wire format: nonce (12 bytes) ‖
 * ciphertext‖tag. The additional data always starts with a label, so a blob wrapped for one purpose cannot be
 * unwrapped as another.
 */
import {
  type BytesLike,
  concatBytes,
  concatLengthPrefixed,
  copyIntoFreshBuffer,
} from "@petitions/sealed-forms/primitives";
import { randomBytes } from "./random.ts";

const NONCE_LENGTH = 12;

async function importAesKey(key: Uint8Array | CryptoKey, usage: KeyUsage): Promise<CryptoKey> {
  if (!(key instanceof Uint8Array)) return key;
  if (key.length !== 32) throw new RangeError("AES-256-GCM needs a 32-byte key");
  return crypto.subtle.importKey("raw", copyIntoFreshBuffer(key), "AES-GCM", false, [usage]);
}

export function additionalData(labelValue: string, ...context: readonly BytesLike[]): Uint8Array {
  return concatLengthPrefixed(labelValue, ...context);
}

export async function aeadEncrypt(
  key: Uint8Array | CryptoKey,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const nonce = randomBytes(NONCE_LENGTH);
  const cryptoKey = await importAesKey(key, "encrypt");
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: copyIntoFreshBuffer(nonce),
      additionalData: copyIntoFreshBuffer(aad),
    },
    cryptoKey,
    copyIntoFreshBuffer(plaintext),
  );
  return concatBytes(nonce, new Uint8Array(ciphertext));
}

/** Throws if the tag does not verify. */
export async function aeadDecrypt(
  key: Uint8Array | CryptoKey,
  sealed: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (sealed.length < NONCE_LENGTH + 16) throw new RangeError("ciphertext too short");
  const cryptoKey = await importAesKey(key, "decrypt");
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: copyIntoFreshBuffer(sealed.subarray(0, NONCE_LENGTH)),
      additionalData: copyIntoFreshBuffer(aad),
    },
    cryptoKey,
    copyIntoFreshBuffer(sealed.subarray(NONCE_LENGTH)),
  );
  return new Uint8Array(plaintext);
}
