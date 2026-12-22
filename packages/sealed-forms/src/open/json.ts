// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Opening a value sealed with `sealJson`. What comes back was written by
 * whoever holds the public key, so it is `unknown` until the caller checks it.
 */
import { fromUtf8 } from "../primitives/encoding.ts";
import { openBytes } from "./hpke.ts";

/** Throws if the message does not authenticate under this label and version, or is not JSON. */
export async function openJson(
  privateKey: Uint8Array,
  sealed: Uint8Array,
  infoLabel: string,
  versionHash: Uint8Array,
): Promise<unknown> {
  return JSON.parse(fromUtf8(await openBytes(privateKey, sealed, infoLabel, versionHash)));
}
