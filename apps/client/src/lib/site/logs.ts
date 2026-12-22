// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Public logs, read to the end. A reader looking for its own entry always
 * downloads the whole log: asking for a slice (a range, or entries after a
 * day) would hint at when this person signed.
 */
import { get } from "./api.ts";

export interface SubmissionsLogEntry {
  seq: number;
  ciphertextHash: string;
  entryHash: string;
  day: string;
}

/** The whole log, every fixed page from the first: which entry a device looks for never shows. */
async function wholeSubmissionsLog(petitionId: string): Promise<SubmissionsLogEntry[]> {
  const entries: SubmissionsLogEntry[] = [];
  for (let page = 0; ; page++) {
    const response = await get<{ entries: SubmissionsLogEntry[]; next: number | null }>(
      `/api/petitions/${encodeURIComponent(petitionId)}/submissions-log?page=${page}`,
      true,
    );
    entries.push(...response.entries);
    if (response.next !== page + 1 || response.entries.length === 0) return entries;
  }
}

/** Whether a reference code H(ciphertext) is in the petition's public log, which only its signer can compute. */
export async function hasSubmissionInLog(petitionId: string, ciphertextHash: string): Promise<boolean> {
  return (await wholeSubmissionsLog(petitionId)).some((entry) => entry.ciphertextHash === ciphertextHash);
}
