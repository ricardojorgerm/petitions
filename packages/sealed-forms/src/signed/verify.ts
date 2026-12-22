// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Checking that a form's key is its creator's: the creator signed the form's creator challenge, and the caller's
 * verifier says whether that signature holds. The SDK holds no signature scheme, and the verifier closes over where the
 * creator's public key comes from.
 */
import { creatorChallenge } from "./challenge.ts";

/**
 * Whether `evidence` is the creator's signature over exactly `challenge`. It answers false for evidence that
 * does not verify, malformed evidence included, and never accepts a signature over other bytes or by a key
 * other than the creator's. It throws only when it cannot run at all.
 */
export type CreatorVerifier<Evidence> = (challenge: Uint8Array, evidence: Evidence) => Promise<boolean>;

/**
 * True only if `verify` accepts `evidence` over this form's creator challenge, derived here from the version
 * hash and the values the site binds, never taken from the caller. An answer other than `true` is a refusal.
 * A verifier's error reaches the caller: a check that could not run is not a signature that failed.
 */
export async function verifyCreator<Evidence>(
  verify: CreatorVerifier<Evidence>,
  evidence: Evidence,
  label: string,
  versionHash: Uint8Array,
  ...bound: readonly Uint8Array[]
): Promise<boolean> {
  return (await verify(await creatorChallenge(label, versionHash, ...bound), evidence)) === true;
}
