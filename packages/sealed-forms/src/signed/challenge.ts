// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What a form's creator signs: `H(label ‖ versionHash ‖ bound…)`, a challenge derived from the form's version
 * hash and whatever else the site binds to the signature. Anyone who has the served document recomputes it.
 */
import { labelledHash } from "../primitives/hash.ts";

export function creatorChallenge(
  label: string,
  versionHash: Uint8Array,
  ...bound: readonly Uint8Array[]
): Promise<Uint8Array> {
  return labelledHash(label, versionHash, ...bound);
}
