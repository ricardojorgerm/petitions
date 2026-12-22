// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The layered account keys (keyring write, recovery sign-in) in their own lazily loaded worker, apart from signing. */
import {
  keyringWriteKeyPair,
  type KeyringWriteBody,
  type LayeredKeyPair,
  recoveryAuthKeyPair,
  signKeyringWrite,
  signRecoveryChallenge,
} from "@petitions/crypto";
import type { Handlers } from "./messaging.ts";

/** What the layered keys worker does: each operation's request fields and its answer. */
export interface LayeredKeyOperations {
  "recovery-public-key": { request: { codeBytes: Uint8Array }; result: Uint8Array };
  "recovery-sign": {
    request: { codeBytes: Uint8Array; nonce: Uint8Array };
    result: { publicKey: Uint8Array; signature: Uint8Array };
  };
  "keyring-write-key": { request: { accountMasterKey: Uint8Array; accountId: string }; result: Uint8Array };
  "keyring-sign": { request: { accountMasterKey: Uint8Array; body: KeyringWriteBody }; result: Uint8Array };
}

/** Runs `use` with a derived key pair, then zeroes its private key whatever happens. */
async function withKeys<T>(keys: Promise<LayeredKeyPair>, use: (keys: LayeredKeyPair) => Promise<T> | T): Promise<T> {
  const pair = await keys;
  try {
    return await use(pair);
  } finally {
    pair.privateKey.fill(0);
  }
}

export const layeredKeyHandlers: Handlers<LayeredKeyOperations> = {
  "keyring-write-key": (request) =>
    withKeys(keyringWriteKeyPair(request.accountMasterKey, request.accountId), (keys) => keys.publicKey),
  "keyring-sign": (request) =>
    withKeys(keyringWriteKeyPair(request.accountMasterKey, request.body.accountId), (keys) =>
      signKeyringWrite(keys, request.body),
    ),
  "recovery-public-key": (request) => withKeys(recoveryAuthKeyPair(request.codeBytes), (keys) => keys.publicKey),
  "recovery-sign": (request) =>
    withKeys(recoveryAuthKeyPair(request.codeBytes), async (keys) => ({
      publicKey: keys.publicKey,
      signature: await signRecoveryChallenge(keys, request.nonce),
    })),
};
