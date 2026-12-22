// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Sealing a plain value to a form's key: `HPKE.Seal(pk, info = infoLabel, aad = versionHash, JCS(value))`, with no
 * padding. For values that are not records, bound to one version of the form as the answers are.
 */
import { sealBytes } from "#sealing";
import { canonicalBytes } from "./primitives/jcs.ts";

export function sealJson(
  publicKey: Uint8Array,
  value: unknown,
  infoLabel: string,
  versionHash: Uint8Array,
): Promise<Uint8Array> {
  return sealBytes(publicKey, canonicalBytes(value), infoLabel, versionHash);
}
