// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Keyring write authority. The site cannot read the keyring, so it cannot tell a genuine update from garbage, and a
 * session cookie alone must not be enough to replace it. Every write is signed with a layered account key
 * (layered-keys.ts) derived from the Account Master Key, so every device and the recovery code reach the same key
 * and the site stores only its public half.
 *
 * The signed message is `JCS(write)` under L(keyring-write), where `write` names the account, the revision it was
 * built on (0 to create) and every field it changes, base64url-encoded.
 */
import { canonicalBytes } from "@petitions/sealed-forms/primitives";
import { deriveLayeredKeyPair, signLayered, verifyLayered, type LayeredKeyPair } from "../primitives/layered-keys.ts";
import { LABELS, layeredSeedLabels } from "./labels.ts";

export interface KeyringWriteBody {
  accountId: string;
  /** The revision the write was built on; 0 when creating the keyring. */
  revision: number;
  encryptedKeyring?: string;
  /** Passkey wraps of the AMK added or replaced, by credential id. */
  passkeyWraps?: Record<string, string>;
  /** A new recovery code: its wrap of the AMK and its public key, always set together. */
  recovery?: KeyringRecovery;
  /** The write key itself, stated once: by the write that creates the keyring, which it signs. */
  writePublicKey?: string;
}

export interface KeyringRecovery {
  wrap: string;
  publicKey: string;
}

export function keyringWriteKeyPair(accountMasterKey: Uint8Array, accountId: string): Promise<LayeredKeyPair> {
  return deriveLayeredKeyPair(accountMasterKey, accountId, layeredSeedLabels("keyring-write"));
}

export function signKeyringWrite(keys: LayeredKeyPair, body: KeyringWriteBody): Promise<Uint8Array> {
  return signLayered(keys, LABELS.keyringWrite, canonicalBytes(body));
}

export function verifyKeyringWrite(
  publicKey: Uint8Array,
  body: KeyringWriteBody,
  signature: Uint8Array,
): Promise<boolean> {
  return verifyLayered(publicKey, LABELS.keyringWrite, canonicalBytes(body), signature);
}
