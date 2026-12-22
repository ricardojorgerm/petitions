// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeWorker, stubBuild } from "@petitions/test-helpers/fake-worker";
import type { OpenRequest } from "../src/workers/render-core.ts";

/** The render worker answers a request with a result message. */
class RenderWorker extends FakeWorker {
  answer(id: number, result: unknown) {
    this.onmessage?.({ data: { id, kind: "result", result } });
  }
}
/** The worker a job started, once it has the job. */
const startedWorker = FakeWorker.nextMessage as () => Promise<RenderWorker>;
let build: ReturnType<typeof stubBuild>;
/** The render worker's file in the build. */
let renderer: ReturnType<typeof build.add>;
/** Any job that starts the worker; closing starts none. */
const request = {} as OpenRequest;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  build = stubBuild();
  renderer = build.add("render.js", "render");
  vi.stubGlobal("Worker", RenderWorker);
  vi.stubGlobal("OffscreenCanvas", class {});
});
afterEach(() => {
  FakeWorker.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("a cancel ends the worker only if the job it named is still running, not a job started since, and says which", async () => {
  const { cancelRenderer, onRendererStopped, openInRenderer } = await import("../src/lib/delivery/renderer.ts");
  const { wasCancelled } = await import("../src/lib/site/dom.ts");
  const stopped = vi.fn();
  onRendererStopped(stopped);
  const started = startedWorker();
  const first = openInRenderer(renderer, request);
  const worker = await started;
  const cancelling = cancelRenderer();
  // The cancelled job stops in time; a new one starts during the wait.
  worker.answer(worker.sent[0]!.id, null);
  await first;
  const second = openInRenderer(renderer, request);
  await vi.advanceTimersByTimeAsync(2_000);
  await cancelling;
  expect(stopped).not.toHaveBeenCalled();
  expect(worker.terminated).toBe(false);
  worker.answer(worker.sent.at(-1)!.id, "done");
  expect(await second).toBe("done");

  // A job that does not stop in time takes the worker with it, as cancelled.
  const stuck = openInRenderer(renderer, request).catch((error: unknown) => error);
  const late = cancelRenderer();
  await vi.advanceTimersByTimeAsync(2_000);
  await late;
  expect(stopped).toHaveBeenCalledOnce();
  expect(wasCancelled(await stuck)).toBe(true);
  expect(worker.terminated).toBe(true);
});

it("a worker crash tells the page that the list is gone, and fails the waiting job with a reason it can explain", async () => {
  const { onRendererStopped, openInRenderer } = await import("../src/lib/delivery/renderer.ts");
  const { wasCancelled } = await import("../src/lib/site/dom.ts");
  const { errorCode } = await import("../src/lib/site/api.ts");
  const stopped = vi.fn();
  onRendererStopped(stopped);
  const started = startedWorker();
  const pending = openInRenderer(renderer, request);
  (await started).onerror?.();
  const error: unknown = await pending.catch((caught: unknown) => caught);
  expect(wasCancelled(error)).toBe(false);
  expect(errorCode(error)).toBe("renderer-stopped");
  expect(stopped).toHaveBeenCalledExactlyOnceWith(error);
});

it("closing ends the worker, and a job still opening or drawing fails as cancelled", async () => {
  const { closeRenderer, openInRenderer } = await import("../src/lib/delivery/renderer.ts");
  const { wasCancelled } = await import("../src/lib/site/dom.ts");
  const started = startedWorker();
  const pending = openInRenderer(renderer, request).catch((error: unknown) => error);
  const worker = await started;
  closeRenderer();
  expect(wasCancelled(await pending)).toBe(true);
  await vi.waitFor(() => expect(worker.terminated).toBe(true));
});

it("a render worker whose file differs from its hash never runs: the job fails as a worker that stopped", async () => {
  const { onRendererStopped, openInRenderer } = await import("../src/lib/delivery/renderer.ts");
  const { errorCode } = await import("../src/lib/site/api.ts");
  const stopped = vi.fn();
  onRendererStopped(stopped);
  build.serve("render.js", "changed");
  const error: unknown = await openInRenderer(renderer, request).catch((caught: unknown) => caught);
  expect(errorCode(error)).toBe("renderer-stopped");
  expect(stopped).toHaveBeenCalledExactlyOnceWith(error);
  expect(FakeWorker.instances).toHaveLength(0);
});
