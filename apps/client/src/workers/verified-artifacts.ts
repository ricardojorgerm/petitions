// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Release-pinned artifact verification around Semaphore's public URL API; no library patches. */
import { publicFetch } from "./site-fetch.ts";
declare const __PROVER_ARTIFACTS__: Record<string, string>;
const checked = new Map<string, Promise<string>>();
/**
 * A blob URL for the prover artifact at `url`, once its SHA-384 matches the digest pinned in this release; each kind is
 * fetched once.
 */
export function verifiedArtifact(url: string, kind: "wasm" | "zkey"): Promise<string> {
  const expected = typeof __PROVER_ARTIFACTS__ !== "undefined" ? __PROVER_ARTIFACTS__[kind] : undefined;
  if (!expected) throw new Error("missing trusted prover artifact digest");
  let result = checked.get(kind);
  if (!result) {
    result = (async () => {
      // Some megabytes: minutes on a slow connection.
      const response = await publicFetch(url, 300_000);
      if (!response.ok) throw new Error("prover artifact unavailable");
      const bytes = await response.arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-384", bytes));
      const actual = "sha384-" + btoa(String.fromCharCode(...hash));
      if (actual !== expected) throw new Error("prover artifact integrity mismatch");
      return URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    })();
    checked.set(kind, result);
    void result.catch(() => checked.delete(kind));
  }
  return result;
}
