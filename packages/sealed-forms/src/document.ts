// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The document hash `H(label ‖ JCS(document))` names one version of a form; the SDK does not own the document's schema.
 */
import { labelledHash } from "./primitives/hash.ts";
import { canonicalBytes } from "./primitives/jcs.ts";

/** Anyone recomputes this from the served document, so a respondent can check the version they were sent. */
export function documentHash(label: string, document: unknown): Promise<Uint8Array> {
  return labelledHash(label, canonicalBytes(document));
}
