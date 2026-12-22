// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { deflateSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { fromBase64Url } from "@petitions/crypto";
import { PORTRAIT } from "../src/delivery/paper.ts";
import { RasterPdf } from "../src/delivery/raster-pdf.ts";
import { lockFile } from "../src/lib/delivery/shared-file.ts";

const page = vi.hoisted(() => ({
  button: Object.assign(new EventTarget(), { disabled: true, setAttribute() {} }),
  note: { textContent: "" },
  status: vi.fn(),
  download: vi.fn(),
}));
vi.mock("../src/lib/site/page.ts", () => ({
  loadPageData: () => ({ locale: "en", messages: {} }),
  loadedPageData: () => undefined,
}));
vi.mock("../src/lib/site/dom.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/site/dom.ts")>()),
  byId: (id: string) => (id === "save-list" ? page.button : page.note),
  downloadBlob: page.download,
  focusSection: vi.fn(),
  status: page.status,
}));
vi.mock("../src/lib/site/work.ts", () => ({ answerWork: async () => "answer" }));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  page.button.disabled = true;
  vi.clearAllMocks();
});

it("keeps the language in the clean address and carries the secret only to the same page", async () => {
  const secret = "A".repeat(22);
  const current = new URL(`https://site.test/l?lang=en#${secret}`);
  const links = [
    "/l?lang=pt-PT",
    "/l?lang=en",
    "/l?aviso=fechar",
    "#main",
    "/ajuda",
    "https://other.test/l?lang=en",
  ].map((href) => new URL(href, current));
  const replaceState = vi.fn();
  const window = new EventTarget();
  vi.stubGlobal("location", current);
  vi.stubGlobal("window", window);
  vi.stubGlobal("history", { replaceState, state: null });
  vi.stubGlobal("document", { querySelectorAll: () => links, addEventListener() {} });
  vi.stubGlobal("fetch", () => new Promise(() => {}));

  await import("../src/pages/received-list.ts");

  expect(replaceState).toHaveBeenCalledWith(null, "", "/l?lang=en");
  expect(links.map((link) => link.href)).toEqual([
    `https://site.test/l?lang=pt-PT#${secret}`,
    `https://site.test/l?lang=en#${secret}`,
    `https://site.test/l?aviso=fechar#${secret}`,
    "https://site.test/l?lang=en#main",
    "https://site.test/ajuda",
    "https://other.test/l?lang=en",
  ]);
  window.dispatchEvent(new Event("hashchange"));
  expect(replaceState).toHaveBeenCalledTimes(2);
  expect(replaceState).toHaveBeenLastCalledWith(null, "", "/l?lang=en");
});

it("puts the token in a header and asks for a fresh one on the press after expiry", async () => {
  const secret = "A".repeat(22);
  vi.stubGlobal("location", new URL(`https://site.test/l#${secret}`));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("history", { replaceState: vi.fn(), state: null });
  vi.stubGlobal("document", { querySelectorAll: () => [], addEventListener() {} });
  const presses: unknown[] = [];
  const parts: { path: string; token: string | null }[] = [];
  const pdf = new RasterPdf();
  const { width, height } = PORTRAIT;
  const pixels = new Blob([deflateSync(new Uint8Array(Math.ceil(width / 2) * height))]);
  const file = new Blob([pdf.page(width, height, pixels), pdf.ending("Shared list fixture")]);
  async function* bytes() {
    yield new Uint8Array(await file.arrayBuffer());
  }
  const locked = await lockFile(bytes(), fromBase64Url(secret)).next();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path.includes("/parts/")) {
      const token = new Headers(init?.headers).get("X-List-Token");
      parts.push({ path, token });
      if (token === "token-2") return new Response(locked.value);
      return Response.json({ error: "resume-token-invalid", message: "Download token expired" }, { status: 400 });
    }
    if (path.endsWith("/download")) {
      presses.push(init?.headers);
      return Response.json({ token: `token-${presses.length}` });
    }
    return Response.json({ bytes: locked.value.length, challenge: "challenge" });
  });
  await import("../src/pages/received-list.ts");
  await vi.waitFor(() => expect(page.button.disabled).toBe(false));

  for (const [message, kind] of [
    ["Download token expired", "error"],
    ["delivery.received.saved", "ok"],
  ]) {
    page.button.dispatchEvent(new Event("click"));
    await vi.waitFor(() => expect(page.button.disabled).toBe(false));
    expect(page.status).toHaveBeenLastCalledWith(message, kind);
  }
  expect(presses).toHaveLength(2);
  expect(parts).toEqual([
    { path: expect.stringMatching(/\/parts\/1$/), token: "token-1" },
    { path: expect.stringMatching(/\/parts\/1$/), token: "token-2" },
  ]);
  const [saved] = page.download.mock.calls[0]!;
  expect(await (saved as Blob).arrayBuffer()).toEqual(await file.arrayBuffer());
});
