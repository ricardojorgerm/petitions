// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, expect, it, vi } from "vitest";
const bytes = new TextEncoder().encode("pinned artifact bytes");
const digest = "sha384-" + Buffer.from(await crypto.subtle.digest("SHA-384", bytes)).toString("base64");
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});
it("passes the checked immutable bytes through a public Blob URL rather than refetching the remote file", async () => {
  vi.stubGlobal("origin", "https://site.test");
  vi.stubGlobal("__PROVER_ARTIFACTS__", { wasm: digest, zkey: digest });
  const original = fetch;
  const fetcher = vi.fn(async () => new Response(bytes));
  vi.stubGlobal("fetch", fetcher);
  const { verifiedArtifact } = await import("../src/workers/verified-artifacts.ts");
  const url = await verifiedArtifact("/untrusted-location.wasm", "wasm");
  expect(url.startsWith("blob:")).toBe(true);
  expect(new Uint8Array(await (await original(url)).arrayBuffer())).toEqual(bytes);
  expect(await verifiedArtifact("/another-location.wasm", "wasm")).toBe(url);
  expect(fetcher).toHaveBeenCalledTimes(1);
  // Public files: no cookie goes with them, and a download that stalls is given up.
  expect(fetcher).toHaveBeenCalledWith(
    new URL("https://site.test/untrusted-location.wasm"),
    expect.objectContaining({ credentials: "omit" }),
  );
  expect((fetcher.mock.calls[0] as unknown[])[1]).toHaveProperty("signal");
  URL.revokeObjectURL(url);
});
it("refuses changed bytes even if page data or a remote manifest supplied their location", async () => {
  vi.stubGlobal("origin", "https://site.test");
  vi.stubGlobal("__PROVER_ARTIFACTS__", { wasm: digest, zkey: digest });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("changed artifact")),
  );
  const { verifiedArtifact } = await import("../src/workers/verified-artifacts.ts");
  await expect(verifiedArtifact("/changed.zkey", "zkey")).rejects.toThrow("integrity mismatch");
});
