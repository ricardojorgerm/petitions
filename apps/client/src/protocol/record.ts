// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Sealing a signer record to the petition key — always before any
 * authentication, so the user commits their data first (every flow).
 * `versionHash` is inside the record and is the HPKE additional data.
 */
import { LABELS, ciphertextHash, sealRecord, toHex } from "@petitions/crypto";
import { openRecord } from "@petitions/crypto/open";
import type { SignerRecord } from "@petitions/core";
import {
  GUEST_WITHDRAWAL_TAG_ID,
  RECORD_SIGNER_ID,
  SEALED_VERSION,
  SEALED_VERSION_ID,
} from "@petitions/core/field-model";

export interface SealedRecord {
  ciphertext: Uint8Array;
  ciphertextHash: Uint8Array;
}

/**
 * The answers sealed with the app's fields: `_version`, `_signer`, and for a guest (`{ guestTag }`, the hex guest
 * withdrawal tag, on a guest-eligible petition) `_guestWithdrawalTag`.
 */
export async function sealSignerRecord(
  petitionPublicKey: Uint8Array,
  versionHash: Uint8Array,
  fields: Record<string, unknown>,
  signer: "member" | "author" | { guestTag: string } = "member",
): Promise<SealedRecord> {
  const record: SignerRecord = {
    v: 1,
    versionHash: toHex(versionHash),
    fields: {
      ...fields,
      [SEALED_VERSION_ID]: SEALED_VERSION,
      ...(typeof signer === "string"
        ? { [RECORD_SIGNER_ID]: signer }
        : { [RECORD_SIGNER_ID]: "guest", [GUEST_WITHDRAWAL_TAG_ID]: signer.guestTag }),
    },
  };
  // Padded to a multiple of 256 bytes, so the ciphertext length says little about the contents.
  const ciphertext = await sealRecord(petitionPublicKey, record, LABELS.sealRecord);
  return { ciphertext, ciphertextHash: await ciphertextHash(ciphertext) };
}

export async function openSignerRecord(
  petitionKey: Uint8Array,
  versionHash: Uint8Array,
  ciphertext: Uint8Array,
): Promise<SignerRecord> {
  return openRecord(petitionKey, ciphertext, LABELS.sealRecord, versionHash);
}
