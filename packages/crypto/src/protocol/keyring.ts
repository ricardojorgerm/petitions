// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Account key hierarchy (docs/architecture.md#key-material).
 *
 *   PRF(passkey, salt = H(L(prf)))                     browser only
 *    └ HKDF(salt = accountId, info = L(kek)) → KEK      one per passkey
 *       └ AES-256-GCM unwraps the Account Master Key (AMK), which is also wrapped under the recovery code
 *          ├ keyring: Semaphore identity secret, petition private keys
 *          └ vault: saved details, receipts, review decisions
 */
import { additionalData, aeadDecrypt, aeadEncrypt } from "../primitives/aead.ts";
import {
  asSecret,
  canonicalBytes,
  fromUtf8,
  labelledHash,
  type Secret,
  sha256,
  toBase64Url,
  utf8,
} from "@petitions/sealed-forms/primitives";
import { hkdfSha256 } from "../primitives/kdf.ts";
import { LABELS } from "./labels.ts";
import { randomBytes } from "../primitives/random.ts";

/** The account's identifier, `base64url(H(L(account) ‖ COSE public key))`: never a key. */
export async function deriveAccountId(coseCredentialPublicKey: Uint8Array): Promise<string> {
  return toBase64Url(await labelledHash(LABELS.account, coseCredentialPublicKey));
}

/** The fixed PRF evaluation input: `H(L(prf))`. */
export function prfSalt(): Promise<Uint8Array> {
  return sha256(utf8(LABELS.prf));
}

export async function deriveKek(prfOutput: Uint8Array, accountId: string): Promise<Secret<Uint8Array>> {
  return asSecret(await hkdfSha256(prfOutput, accountId, LABELS.kek));
}

export function generateAccountMasterKey(): Secret<Uint8Array> {
  return asSecret(randomBytes(32));
}

/** What a wrap of the AMK is under: one passkey's KEK, or the recovery code's wrapping key. */
export type AmkWrapper = { kind: "passkey"; credentialId: string } | { kind: "recovery" };

/**
 * AAD = L(amk-wrap) ‖ accountId ‖ kind (‖ credentialId): the kind is bound on its own, so no credential id can
 * pass for the recovery wrap or the reverse.
 */
const wrapAdditionalData = (accountId: string, wrapper: AmkWrapper) =>
  wrapper.kind === "passkey"
    ? additionalData(LABELS.amkWrap, accountId, wrapper.kind, wrapper.credentialId)
    : additionalData(LABELS.amkWrap, accountId, wrapper.kind);

export function wrapAccountMasterKey(
  wrappingKey: Uint8Array | CryptoKey,
  accountMasterKey: Uint8Array,
  accountId: string,
  wrapper: AmkWrapper,
): Promise<Uint8Array> {
  return aeadEncrypt(wrappingKey, accountMasterKey, wrapAdditionalData(accountId, wrapper));
}

/** Throws when `wrappingKey`, `accountId` or `wrapper` is not the one the key was wrapped with. */
export async function unwrapAccountMasterKey(
  wrappingKey: Uint8Array | CryptoKey,
  wrapped: Uint8Array,
  accountId: string,
  wrapper: AmkWrapper,
): Promise<Secret<Uint8Array>> {
  return asSecret(await aeadDecrypt(wrappingKey, wrapped, wrapAdditionalData(accountId, wrapper)));
}

/** Contents of the keyring, encrypted under the AMK and stored as one opaque blob. */
export interface Keyring {
  version: 1;
  /** base64url of the 32-byte Semaphore identity private key. */
  identitySecret: string;
  /** Optional until first publication; never admitted for ordinary signing or used for withdrawal. */
  authorIdentitySecret?: string;
  /** petitionId → base64url HPKE private key (authors only). */
  petitionKeys: Record<string, string>;
  /** Weekly allowance slots: slot → the device holding it (a random id kept on that device) and when it took it. */
  slots?: Record<string, { device: string; at: number }>;
}

export function newKeyring(): Keyring {
  return {
    version: 1,
    identitySecret: toBase64Url(randomBytes(32)),
    petitionKeys: {},
  };
}

/**
 * ISO/IEC 7816-4 padding: the bytes, a `0x80` marker, then zeros up to a multiple of `step`. What is stored
 * then shows only which step the content reached, not its length.
 */
function pad(bytes: Uint8Array, step: number): Uint8Array {
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / step) * step);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  return padded;
}

/** The bytes before the padding; throws when there is none, so an unpadded value is never read as padded. */
function unpad(padded: Uint8Array): Uint8Array {
  const end = padded.lastIndexOf(0x80);
  if (end < 0 || padded.subarray(end + 1).some((byte) => byte !== 0)) throw new TypeError("invalid padding");
  return padded.subarray(0, end);
}

/**
 * The step in bytes a keyring is padded to, so its size does not count an account's devices (each allowance slot
 * adds about 60 bytes). One step holds the secrets and every slot at the default limit; petition keys (about 85
 * bytes each) can reach the next step, and how many petitions an account wrote is public anyway.
 */
const KEYRING_STEP = 512;

export function encryptKeyring(accountMasterKey: Uint8Array, accountId: string, keyring: Keyring): Promise<Uint8Array> {
  return encryptBlob(accountMasterKey, LABELS.identity, accountId, keyring, KEYRING_STEP);
}

export function decryptKeyring(
  accountMasterKey: Uint8Array,
  accountId: string,
  encrypted: Uint8Array,
): Promise<Keyring> {
  return decryptBlob<Keyring>(accountMasterKey, LABELS.identity, accountId, encrypted);
}

/** Petition private key wrap under the AMK, AAD = petitionId. */
export function wrapPetitionKey(
  accountMasterKey: Uint8Array,
  petitionId: string,
  privateKey: Uint8Array,
): Promise<Uint8Array> {
  return aeadEncrypt(accountMasterKey, privateKey, additionalData(LABELS.petitionKeyWrap, petitionId));
}

export async function unwrapPetitionKey(
  accountMasterKey: Uint8Array,
  petitionId: string,
  wrapped: Uint8Array,
): Promise<Secret<Uint8Array>> {
  return asSecret(await aeadDecrypt(accountMasterKey, wrapped, additionalData(LABELS.petitionKeyWrap, petitionId)));
}

/**
 * Vault and draft blobs: padded to a multiple of `padTo` bytes before encryption to hide their size. `context`
 * names the record (its id), so the site cannot serve one record's blob as another's.
 */
export async function encryptBlob(
  accountMasterKey: Uint8Array,
  labelValue: string,
  accountId: string,
  value: unknown,
  padTo = 1024,
  ...context: string[]
): Promise<Uint8Array> {
  const json = canonicalBytes(value);
  const padded = pad(json, padTo);
  try {
    return await aeadEncrypt(accountMasterKey, padded, additionalData(labelValue, accountId, ...context));
  } finally {
    json.fill(0);
    padded.fill(0);
  }
}

export async function decryptBlob<T>(
  accountMasterKey: Uint8Array,
  labelValue: string,
  accountId: string,
  encrypted: Uint8Array,
  ...context: string[]
): Promise<T> {
  const padded = await aeadDecrypt(accountMasterKey, encrypted, additionalData(labelValue, accountId, ...context));
  try {
    return JSON.parse(fromUtf8(unpad(padded))) as T;
  } finally {
    padded.fill(0);
  }
}
