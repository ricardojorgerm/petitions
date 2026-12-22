// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The ML-DSA verifier a worker starts for itself runs only from the bytes the worker's own bundle was built with. */
import { afterEach, expect, it, vi } from "vitest";
import { FakeWorker, stubBuild } from "@petitions/test-helpers/fake-worker";

const check = [44, new Uint8Array(1), new Uint8Array(2), new Uint8Array(3)] as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  FakeWorker.reset();
});

it("asks the verifier started from the checked file, and answers what it answers", async () => {
  const build = stubBuild();
  vi.stubGlobal("__ML_DSA_VERIFIER__", build.add("ml-dsa-verify.js", "verifier"));
  const { loadMlDsaVerifier } = await import("../src/workers/ml-dsa-verifier.ts");
  const asked = FakeWorker.nextMessage();
  const verified = (await loadMlDsaVerifier())(...check);
  const worker = await asked;
  expect(await worker.script?.text()).toBe("verifier");
  expect(worker.sent[0]).toMatchObject({ request: { type: "verify", input: check } });
  worker.onmessage!({ data: { id: worker.sent[0]!.id, ok: true, result: true } });
  expect(await verified).toBe(true);
});

it("refuses a verifier file that differs from its hash: the check fails, and nothing runs", async () => {
  const build = stubBuild();
  vi.stubGlobal("__ML_DSA_VERIFIER__", build.add("ml-dsa-verify.js", "verifier"));
  build.serve("ml-dsa-verify.js", "changed");
  const { loadMlDsaVerifier } = await import("../src/workers/ml-dsa-verifier.ts");
  await expect((await loadMlDsaVerifier())(...check)).rejects.toThrow("worker stopped");
  expect(FakeWorker.instances).toHaveLength(0);
});
