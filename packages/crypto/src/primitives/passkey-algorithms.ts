// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The passkey algorithms, most preferred first. Identifiers and key types are COSE's (RFC 9053; ML-DSA RFC 9964). No
 * browser has ML-DSA built in, so its verifier is code a browser fetches on first use; the others are in the bundles.
 */

/** COSE key types: octet key pair, elliptic curve, RSA, algorithm key pair. */
export const COSE_OKP = 1;
export const COSE_EC2 = 2;
const COSE_RSA = 3;
export const COSE_AKP = 7;

/** An ML-DSA parameter set, by FIPS 204's number for it: ML-DSA-44, -65 or -87. */
export type MlDsaParameterSet = 44 | 65 | 87;

export type PasskeyAlgorithm = { id: number } & (
  | { keyType: typeof COSE_AKP; parameterSet: MlDsaParameterSet; publicKeyBytes: number; signatureBytes: number }
  | { keyType: typeof COSE_EC2; curve: number; namedCurve: string; hash: string; componentBytes: number }
  | { keyType: typeof COSE_OKP; curve: number }
  | { keyType: typeof COSE_RSA; hash: string }
);

// Named where the limits below repeat them.
const ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
const ML_DSA_87_SIGNATURE_BYTES = 4627;

/** The longest passkey public key and signature, in bytes: ML-DSA-87's. Requests and storage follow them. */
export const PASSKEY_LIMITS = {
  publicKeyBytes: ML_DSA_87_PUBLIC_KEY_BYTES,
  signatureBytes: ML_DSA_87_SIGNATURE_BYTES,
};

export const PASSKEY_ALGORITHMS: readonly PasskeyAlgorithm[] = [
  { id: -48, keyType: COSE_AKP, parameterSet: 44, publicKeyBytes: 1312, signatureBytes: 2420 },
  { id: -49, keyType: COSE_AKP, parameterSet: 65, publicKeyBytes: 1952, signatureBytes: 3309 },
  {
    id: -50,
    keyType: COSE_AKP,
    parameterSet: 87,
    publicKeyBytes: ML_DSA_87_PUBLIC_KEY_BYTES,
    signatureBytes: ML_DSA_87_SIGNATURE_BYTES,
  },
  { id: -35, keyType: COSE_EC2, curve: 2, namedCurve: "P-384", hash: "SHA-384", componentBytes: 48 },
  { id: -8, keyType: COSE_OKP, curve: 6 },
  { id: -7, keyType: COSE_EC2, curve: 1, namedCurve: "P-256", hash: "SHA-256", componentBytes: 32 },
  { id: -257, keyType: COSE_RSA, hash: "SHA-256" },
];

export const passkeyAlgorithm = (id: unknown) => PASSKEY_ALGORITHMS.find((algorithm) => algorithm.id === id);
