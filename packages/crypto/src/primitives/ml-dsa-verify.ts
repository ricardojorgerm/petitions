// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * ML-DSA passkey signatures (FIPS 204, pure, empty context, as RFC 9964 has authenticators sign), by the parameter
 * set the key's algorithm names. The client build starts this on first use (`#ml-dsa-verifier`).
 */
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import type { MlDsaParameterSet } from "./passkey-algorithms.ts";

export type MlDsaVerify = (
  parameterSet: MlDsaParameterSet,
  publicKey: Uint8Array,
  data: Uint8Array,
  signature: Uint8Array,
) => boolean | Promise<boolean>;

const IMPLEMENTATIONS = { 44: ml_dsa44, 65: ml_dsa65, 87: ml_dsa87 };

export const verifyMlDsa: MlDsaVerify = (parameterSet, publicKey, data, signature) =>
  IMPLEMENTATIONS[parameterSet].verify(signature, data, publicKey);

export const loadMlDsaVerifier = async (): Promise<MlDsaVerify> => verifyMlDsa;
