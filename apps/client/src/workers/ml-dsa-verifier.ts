// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `#ml-dsa-verifier` in browser bundles: the worker that checks a passkey starts the verifier on first use, as a
 * worker of its own, from bytes that match the hash this bundle was built with.
 */
import type { Asset } from "@petitions/rendering";
import type { MlDsaVerify } from "@petitions/crypto/ml-dsa-verify";
import { operationWorker } from "./messaging.ts";

declare const __ML_DSA_VERIFIER__: Asset;

export interface MlDsaOperations {
  verify: { request: { input: Parameters<MlDsaVerify> }; result: boolean };
}

const client = operationWorker<MlDsaOperations>(() => __ML_DSA_VERIFIER__, "ML-DSA verifier");

export const loadMlDsaVerifier =
  async (): Promise<MlDsaVerify> =>
  (...input) =>
    client.call({ type: "verify", input });
