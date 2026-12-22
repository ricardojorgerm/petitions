// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, expect, it, vi } from "vitest";
import { savePdf } from "../src/lib/delivery/saving.ts";

vi.mock("../src/lib/site/page.ts", () => ({ loadedPageData: () => ({ downloadWorker: "download.js" }) }));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

it("stops a pending page when the browser cancels, and releases the worker's download address", async () => {
  const worker = new EventTarget();
  vi.stubGlobal("self", worker);
  vi.stubGlobal("navigator", {
    serviceWorker: {
      register: async () => ({
        active: {
          state: "activated",
          postMessage(data: object, transfer: Transferable[]) {
            const ports = transfer.filter((entry) => entry instanceof MessagePort);
            const sent = structuredClone({ data, ports }, { transfer });
            worker.dispatchEvent(new MessageEvent("message", sent));
          },
        },
      }),
    },
  });
  let url: string;
  let respond!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => (respond = resolve));
  const fetchDownload = (href: string, respondWith: (response: Response) => void) =>
    worker.dispatchEvent(Object.assign(new Event("fetch"), { request: { url: href }, respondWith }));
  vi.stubGlobal("location", {
    assign(path: string) {
      url = new URL(path, "https://site.test").href;
      fetchDownload(url, respond);
    },
  });
  await import("../src/workers/download-worker.ts");

  let drawing!: () => void;
  const started = new Promise<void>((resolve) => (drawing = resolve));
  const ended = vi.fn();
  async function* pages(signal: AbortSignal) {
    try {
      yield new Uint8Array([1]);
      drawing();
      await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    } finally {
      ended();
    }
  }
  const saving = savePdf("list.pdf", pages).catch((error: unknown) => error);
  const reader = (await response).body!.getReader();
  await expect(reader.read()).resolves.toEqual({ done: false, value: new Uint8Array([1]) });
  await started;
  await reader.cancel();
  await expect(saving).resolves.toMatchObject({ name: "AbortError" });
  expect(ended).toHaveBeenCalledOnce();
  const responded = vi.fn();
  fetchDownload(url!, responded);
  expect(responded).not.toHaveBeenCalled();
});
