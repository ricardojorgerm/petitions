// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Main-thread client for the layered keys worker: keyring writes and the recovery sign-in. */
import type { KeyringWriteBody } from "@petitions/crypto";
import type { LayeredKeyOperations } from "../../workers/layered-keys-core.ts";
import { operationWorker } from "../../workers/messaging.ts";
import { loadedPageData } from "./page.ts";

const client = operationWorker<LayeredKeyOperations>(() => loadedPageData()?.layeredKeys, "account keys helper");

export const recoveryPublicKeyInWorker = (codeBytes: Uint8Array) =>
  client.call({ type: "recovery-public-key", codeBytes });
export const recoverySignInWorker = (codeBytes: Uint8Array, nonce: Uint8Array) =>
  client.call({ type: "recovery-sign", codeBytes, nonce });
export const keyringWriteKeyInWorker = (accountMasterKey: Uint8Array, accountId: string) =>
  client.call({ type: "keyring-write-key", accountMasterKey, accountId });
export const signKeyringWriteInWorker = (accountMasterKey: Uint8Array, body: KeyringWriteBody) =>
  client.call({ type: "keyring-sign", accountMasterKey, body });
