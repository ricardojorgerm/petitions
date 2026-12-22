// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What a proof of a unique answer binds, each a labelled hash with the caller's own label. The scope makes the
 * nullifier equal for one identity on one form and unlinkable across forms; the message ties the proof to one record of
 * one version, and to whatever else the site binds. A proof whose message binds less can be replayed onto another
 * record.
 */
import { labelledHash } from "../primitives/hash.ts";

/** `H(label ‖ formId)`: the scope a form's answers are unique in. */
export function answerScope(label: string, formId: string): Promise<Uint8Array> {
  return labelledHash(label, formId);
}

/** `H(label ‖ versionHash ‖ H(ciphertext) ‖ bound…)`: the message of a proof for one sealed answer. */
export function answerMessage(
  label: string,
  versionHash: Uint8Array,
  ciphertextHash: Uint8Array,
  ...bound: readonly Uint8Array[]
): Promise<Uint8Array> {
  return labelledHash(label, versionHash, ciphertextHash, ...bound);
}

/** `H(label ‖ formId ‖ versionHash ‖ challenge)`: the message of a proof that takes an answer back. */
export function retractionMessage(
  label: string,
  formId: string,
  versionHash: Uint8Array,
  challenge: Uint8Array,
): Promise<Uint8Array> {
  return labelledHash(label, formId, versionHash, challenge);
}
