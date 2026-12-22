// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeWorker, stubBuild } from "@petitions/test-helpers/fake-worker";
import { operationWorker } from "../src/workers/messaging.ts";

let build: ReturnType<typeof stubBuild>;
/** A worker that echoes text, in the build as `content`. */
const echoWorker = (content = "echo") => {
  const asset = build.add("worker.js", content);
  return operationWorker<{ echo: { request: { text: string }; result: string } }>(() => asset, "test");
};
const echo = (text: string) => ({ type: "echo" as const, text });
/** Answers the worker's message `index` with `result`. */
const answer = (worker: FakeWorker, index: number, result: string) =>
  worker.onmessage!({ data: { id: worker.sent[index]!.id, ok: true, result } });

beforeEach(() => {
  build = stubBuild();
});
afterEach(() => {
  vi.unstubAllGlobals();
  FakeWorker.reset();
});

describe("a worker's code", () => {
  it("is the file's bytes, fetched once with the hash the page carries", async () => {
    const client = echoWorker("the worker's code");
    const sent = FakeWorker.nextMessage();
    const calls = [client.call(echo("one")), client.call(echo("two"))];
    const worker = await sent;
    await Promise.resolve();
    expect(await worker.script?.text()).toBe("the worker's code");
    answer(worker, 0, "first");
    answer(worker, 1, "second");
    expect(await Promise.all(calls)).toEqual(["first", "second"]);
    expect(FakeWorker.instances).toHaveLength(1);
    expect(build.fetched).toEqual([{ path: "/static/build/worker.js", integrity: expect.stringMatching(/^sha384-/) }]);
  });

  it("stays at its address until the worker has answered or is ended, then is freed", async () => {
    const client = echoWorker();
    const sent = FakeWorker.nextMessage();
    const call = client.call(echo("one"));
    const worker = await sent;
    expect(worker.scriptStillThere).toBe(true);
    answer(worker, 0, "first");
    await call;
    expect(worker.scriptStillThere).toBe(false);

    const unanswered = echoWorker();
    const again = FakeWorker.nextMessage();
    unanswered.call(echo("two")).catch(() => undefined);
    const ended = await again;
    expect(ended.scriptStillThere).toBe(true);
    unanswered.stop();
    await vi.waitFor(() => expect(ended.terminated).toBe(true));
    await vi.waitFor(() => expect(ended.scriptStillThere).toBe(false));
  });

  it("never runs when the file served differs from its hash: the call fails as a worker that stopped", async () => {
    const client = echoWorker();
    build.serve("worker.js", "changed");
    await expect(client.call(echo("one"))).rejects.toThrow("test: worker stopped");
    expect(FakeWorker.instances).toHaveLength(0);
    // Nothing asks for the file without its hash.
    expect(build.fetched.every((request) => request.integrity)).toBe(true);

    build.serve("worker.js", "echo");
    const sent = FakeWorker.nextMessage();
    const next = client.call(echo("two"));
    answer(await sent, 0, "ran");
    expect(await next).toBe("ran");
  });

  it("fails the call the same way on a site whose build has no such worker", async () => {
    const client = operationWorker<{ echo: { request: { text: string }; result: string } }>(() => null, "test");
    await expect(client.call(echo("one"))).rejects.toThrow("test: worker stopped");
    expect(FakeWorker.instances).toHaveLength(0);
  });
});

describe("worker failure recovery", () => {
  it.each(["onerror", "onmessageerror"] as const)(
    "rejects all requests on %s and starts a new worker",
    async (event) => {
      const client = echoWorker();
      const sent = FakeWorker.nextMessage();
      const outcomes = Promise.allSettled([client.call(echo("one")), client.call(echo("two"))]);
      (await sent)[event]!();
      expect((await outcomes).every((result) => result.status === "rejected")).toBe(true);
      expect(FakeWorker.instances[0]!.terminated).toBe(true);
      const again = FakeWorker.nextMessage();
      const next = client.call(echo("three"));
      answer(await again, 0, "recovered");
      expect(FakeWorker.instances).toHaveLength(2);
      expect(await next).toBe("recovered");
    },
  );

  it("rejects, never throws, when the browser cannot start the worker, and starts one later", async () => {
    const client = echoWorker();
    let blocked = true;
    vi.stubGlobal(
      "Worker",
      class extends FakeWorker {
        constructor(url: string) {
          if (blocked) throw new Error("blocked");
          super(url);
        }
      },
    );
    await expect(client.call(echo("one"))).rejects.toThrow("test: worker stopped");
    blocked = false;
    const sent = FakeWorker.nextMessage();
    const next = client.call(echo("two"));
    answer(await sent, 0, "started");
    expect(await next).toBe("started");
  });

  it("fails only the request that cannot be sent; the others are still answered", async () => {
    FakeWorker.refuses = (message) => (message["request"] as { text?: string }).text === "uncloneable";
    const client = echoWorker();
    const first = client.call(echo("first"));
    await expect(client.call(echo("uncloneable"))).rejects.toThrow("could not clone");
    const worker = FakeWorker.instances[0]!;
    expect(worker.terminated).toBe(false);
    answer(worker, 0, "answered");
    expect(await first).toBe("answered");
  });
});
