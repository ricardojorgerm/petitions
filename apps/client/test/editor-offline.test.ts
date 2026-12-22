// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The editor's offline worker: what it keeps, and what it answers with once the network is gone. */
import { beforeAll, expect, it, vi } from "vitest";

const origin = "https://peticoes.example";
const handlers = new Map<string, (event: unknown) => void>();
/** Every cache by name, each a map of key to body. */
const stores = new Map<string, Map<string, string>>();
const open = (name: string) => {
  if (!stores.has(name)) stores.set(name, new Map());
  const store = stores.get(name)!;
  return {
    put: async (key: string, response: Response) => void store.set(key, await response.text()),
    match: async (key: string) => (store.has(key) ? new Response(store.get(key)) : undefined),
  };
};
let online = true;
const network = new Map<string, string>();

beforeAll(async () => {
  vi.stubGlobal("self", {
    location: { href: `${origin}/static/build/editor-offline-NEW.js`, origin },
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
  });
  vi.stubGlobal("caches", {
    open: async (name: string) => open(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    // Like the browser's: every cache, oldest first.
    match: async (key: string) => {
      for (const name of stores.keys()) {
        const found = await open(name).match(key);
        if (found) return found;
      }
      return undefined;
    },
  });
  vi.stubGlobal("fetch", async (input: string | { url: string }) => {
    const url = typeof input === "string" ? input : input.url;
    if (!online || !network.has(url)) throw new TypeError("offline");
    return new Response(network.get(url));
  });
  await import("../src/workers/editor-offline.ts");
});

/** The page asks the worker to keep `urls`; resolves once it has. */
async function precache(urls: string[]): Promise<void> {
  let done: Promise<unknown> = Promise.resolve();
  handlers.get("message")!({
    data: urls,
    waitUntil: (work: Promise<unknown>) => (done = work),
  });
  await done;
}

/** What the worker answers a page's GET of `path` with. */
async function load(path: string): Promise<string> {
  let answer: Promise<Response> | undefined;
  handlers.get("fetch")!({
    request: { url: `${origin}${path}`, method: "GET" },
    respondWith: (response: Promise<Response>) => (answer = response),
  });
  return (await answer!).text();
}

it("keeps every file it can fetch even when one of them cannot be", async () => {
  online = true;
  network.set(`${origin}/criar`, "shell");
  network.set(`${origin}/static/build/create-2.js`, "script");
  await precache([`${origin}/criar`, `${origin}/static/build/missing.js`, `${origin}/static/build/create-2.js`]);
  online = false;
  expect(await load("/static/build/create-2.js")).toBe("script");
  expect(await load("/criar?draft=abc&step=2")).toBe("shell");
});

it("answers offline with the shell in the language the address asks for", async () => {
  online = true;
  network.set(`${origin}/criar?lang=en`, "English shell");
  network.set(`${origin}/criar?lang=pt-PT`, "Portuguese shell");
  await load("/criar?lang=en");
  await load("/criar?lang=pt-PT");
  online = false;
  expect(await load("/criar?lang=en&draft=abc")).toBe("English shell");
});

it("answers offline from what the prior build kept when this build has no copy yet", async () => {
  stores.set(
    "petitions-editor-/static/build/editor-offline-OLD.js",
    new Map([[`${origin}/static/build/old.css`, "styles"]]),
  );
  online = false;
  expect(await load("/static/build/old.css")).toBe("styles");
});
