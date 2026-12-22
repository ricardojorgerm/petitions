// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The list store's addresses and request handling, plus integration with the Garage at LIST_STORAGE_TEST_URL
 * (.github/workflows/ci.yml starts one).
 */
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Busy } from "@petitions/core";
import { createS3Files, parseS3Url } from "../src/index.ts";

const url = process.env["LIST_STORAGE_TEST_URL"];

describe("a list store's address", () => {
  it("reads the key, the host and the bucket, and a region when one is given", () => {
    expect(parseS3Url("https://key%2Fid:se%40cret@store.internal:3900/lists")).toEqual({
      endpoint: "https://store.internal:3900",
      bucket: "lists",
      accessKeyId: "key/id",
      secretAccessKey: "se@cret",
    });
    expect(parseS3Url("http://k:s@garage:3900/lists?region=garage")?.region).toBe("garage");
  });

  it("refuses any other form", () => {
    for (const text of [
      "not a url",
      "ftp://k:s@host/lists",
      "https://host/lists",
      "https://k@host/lists",
      "https://k:s@host/",
      "https://k:s@host/Lists",
      "https://k:s@host/lists/more",
      "https://k:s@host/lists#part",
      "https://k:s@host/lists?versioning=1",
      "https://k%zz:s@host/lists",
      "https://k:s%FF@host/lists",
    ])
      expect(parseS3Url(text), text).toBeUndefined();
  });
});

describe("the list store's requests", () => {
  const location = parseS3Url("http://key:secret@store.test/lists?region=garage")!;
  const part = "file/1";
  afterEach(() => vi.restoreAllMocks());

  it("releases the bodies of rejected requests, including responses retried by the store", async () => {
    const released: number[] = [];
    const response = (status: number) =>
      new Response(new ReadableStream({ cancel: () => void released.push(status) }), { status });
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response(429))
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(403));

    await expect(createS3Files(location).get(part)).rejects.toBeInstanceOf(Busy);
    expect(released).toEqual([429, 503, 403]);
  });

  it("only treats an S3 missing-object response as absence", async () => {
    const missing = (code: string) => new Response(`<Error><Code>${code}</Code></Error>`, { status: 404 });
    const fetch = vi.spyOn(globalThis, "fetch");
    const files = createS3Files(location);
    fetch.mockResolvedValueOnce(missing("NoSuchKey"));
    await expect(files.get(part)).resolves.toBeUndefined();
    fetch.mockResolvedValueOnce(missing("NoSuchKey"));
    await expect(files.delete(part)).resolves.toBeUndefined();
    fetch.mockResolvedValueOnce(missing("NoSuchBucket"));
    await expect(files.get(part)).rejects.toBeInstanceOf(Busy);
    fetch.mockResolvedValueOnce(missing("NoSuchBucket"));
    await expect(files.delete(part)).rejects.toBeInstanceOf(Busy);
    fetch.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    await expect(files.get(part)).rejects.toBeInstanceOf(Busy);
  });

  it("releases an oversized S3 error response without waiting for it to end", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(65_536)),
      cancel,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(body, { status: 404 }));
    await expect(createS3Files(location).get(part)).rejects.toBeInstanceOf(Busy);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps a download open while the recipient pauses between reads", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) =>
      timeout(milliseconds === 30_000 ? 50 : milliseconds),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
      const { signal } = request as Request;
      return new Response(
        new ReadableStream({
          start(stream) {
            signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
            stream.enqueue(Uint8Array.of(1));
            stream.enqueue(Uint8Array.of(2));
          },
        }),
      );
    });
    const reader = (await createS3Files(location).get(part))!.getReader();
    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(1) });
    await sleep(100);
    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(2) });
    await reader.cancel();
  });

  it.each(["deadline", "cancellation"])(
    "releases a stalled download on %s",
    async (end) => {
      const guard = AbortSignal.timeout(2_000);
      const timer = globalThis.setTimeout;
      if (end === "deadline")
        vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) =>
          timer(callback, delay === 30_000 ? 1_000 : delay, ...args),
        );
      const server = createServer((_request, response) => {
        response.writeHead(200, { "content-length": 2 });
        response.write("a");
      });
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const { port } = server.address() as { port: number };
        const closed = once(server, "connection", { signal: guard }).then(([socket]) =>
          once(socket, "close", { signal: guard }),
        );
        const files = createS3Files({ ...location, endpoint: `http://127.0.0.1:${port}` });
        const reader = (await files.get(part))!.getReader();
        expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([97]) });
        const finished = end === "deadline" ? expect(reader.read()).rejects.toThrow() : reader.cancel();
        await Promise.all([finished, closed]);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    },
    3_000,
  );
});

describe.skipIf(!url)("the list store on an S3-style service", () => {
  const files = () => createS3Files(parseS3Url(url!)!);
  const name = () => `${crypto.randomUUID()}/1`;
  const read = async (stream: ReadableStream<Uint8Array> | undefined) =>
    stream && new Uint8Array(await new Response(stream).arrayBuffer());

  it("keeps a part until it is deleted, and answers nothing for one it does not hold", async () => {
    const store = files();
    const part = name();
    const bytes = crypto.getRandomValues(new Uint8Array(65_536));
    await store.put(part, bytes);
    expect(await read(await store.get(part))).toEqual(bytes);
    await store.delete(part);
    expect(await store.get(part)).toBeUndefined();
    await store.delete(part);
  });

  it("is busy when the store cannot be reached, or refuses the site's key", async () => {
    const location = parseS3Url(url!)!;
    const unreachable = createS3Files({ ...location, endpoint: "http://127.0.0.1:9" });
    await expect(unreachable.put(name(), new Uint8Array(1))).rejects.toBeInstanceOf(Busy);
    const refused = createS3Files({ ...location, secretAccessKey: "0".repeat(64) });
    await expect(refused.get(name())).rejects.toBeInstanceOf(Busy);
  });

  it("is busy when the bucket is missing", async () => {
    const files = createS3Files({ ...parseS3Url(url!)!, bucket: `missing-${crypto.randomUUID()}` });
    await expect(files.get(name())).rejects.toBeInstanceOf(Busy);
    await expect(files.delete(name())).rejects.toBeInstanceOf(Busy);
  });
});
