// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import {
  additionalData,
  aeadDecrypt,
  aeadEncrypt,
  fromBase64Url,
  sharedListLabel,
  toBase64Url,
} from "@petitions/crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { DrawnFile, ShareAccess } from "../src/pages/shared-list.ts";
import { sharedFileId } from "../src/lib/delivery/shared-file.ts";

class Control extends EventTarget {
  hidden = false;
  value = "";
  disabled = false;
  setAttribute() {}
  replaceChildren() {}
  focus() {}
  click() {
    if (!this.disabled) this.dispatchEvent(new Event("click"));
  }
}

const page = vi.hoisted(() => ({
  controls: new Map<string, Control>(),
  data: { petitionId: "petition", origin: "https://site.test" },
  status: vi.fn(),
}));
vi.mock("../src/lib/site/page.ts", () => ({ loadPageData: () => page.data }));
vi.mock("../src/lib/site/dom.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/site/dom.ts")>()),
  byId: (id: string) => {
    if (!page.controls.has(id)) page.controls.set(id, new Control());
    return page.controls.get(id)!;
  },
  focusSection: vi.fn(),
  show: (control: Control, visible: boolean) => (control.hidden = !visible),
  status: page.status,
}));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  page.controls.clear();
  page.status.mockClear();
});

const account = { accountId: "author", amk: new Uint8Array(32) };
const facts = { expiresOn: "2027-01-01", bytes: 42, downloads: 0, downloadsAllowed: 10 };
const control = (key: string) => page.controls.get(key)!;

async function openPanel(requests: object, link: object | null = null) {
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", { getElementById: () => null, addEventListener() {} });
  await import("../src/pages/shared-list.ts");
  window.dispatchEvent(
    new CustomEvent("petitions:shared-list", {
      detail: {
        t: {
          t: (key: string) => (key === "error.list-damaged" ? "The link does not match" : key),
          day: (day: string) => day,
        },
        requests,
        link,
        unlockAccount: async () => account,
      } as ShareAccess,
    }),
  );
  return window;
}

it("keeps all link actions waiting through completion and forgets the link when the author closes the list", async () => {
  let start!: (body: { fileId: string; authorLink: string }) => void;
  const started = new Promise<{ fileId: string; authorLink: string }>((resolve) => (start = resolve));
  let finish!: (answer: { sharedList: object }) => void;
  const completion = new Promise<{ sharedList: object }>((resolve) => (finish = resolve));
  const post = vi.fn(async (path: string, body: { fileId: string; authorLink: string }) => {
    if (path.endsWith("/complete")) return completion;
    start(body);
    return {};
  });
  const del = vi.fn();
  const old = { ...facts, fileId: "old", authorLink: null };
  const window = await openPanel({ post, put: vi.fn(), del }, old);
  window.dispatchEvent(
    new CustomEvent<DrawnFile>("petitions:drawn-list", {
      detail: {
        exportNo: 1,
        async draw(_progressKey, take) {
          await take((async function* () {})(), new AbortController());
          return true;
        },
      },
    }),
  );
  const make = control("share-list");
  make.click();
  const { fileId, authorLink } = await started;
  const opened = await aeadDecrypt(
    account.amk,
    fromBase64Url(authorLink),
    additionalData(sharedListLabel("link"), account.accountId, page.data.petitionId, fileId),
  );
  expect(await sharedFileId(opened)).toBe(fileId);
  await vi.waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(expect.stringMatching(/\/complete$/), expect.anything()),
  );
  control("shared-list-delete").click();
  expect(del).not.toHaveBeenCalled();

  window.dispatchEvent(new Event("petitions:forget-shared-link"));
  finish({ sharedList: { ...facts, fileId, authorLink } });
  await vi.waitFor(() => expect(make.disabled).toBe(false));
  expect(control("shared-list-link").value).toBe("");

  control("shared-list-show").click();
  await vi.waitFor(() => expect(control("shared-list-link").value).toMatch(/^https:\/\/site\.test\/l#/));
  window.dispatchEvent(new Event("petitions:forget-shared-link"));
  expect(control("shared-list-link").value).toBe("");
});

it("opens a sealed link only when the recovered secret names the returned file", async () => {
  const secret = new Uint8Array(16).fill(2);
  const fileId = await sharedFileId(secret);
  const seal = async (id: string) =>
    toBase64Url(
      await aeadEncrypt(
        account.amk,
        secret,
        additionalData(sharedListLabel("link"), account.accountId, page.data.petitionId, id),
      ),
    );
  await openPanel({}, { ...facts, authorLink: await seal("another-file"), fileId: "another-file" });
  const show = control("shared-list-show");
  show.click();
  await vi.waitFor(() => expect(show.disabled).toBe(false));
  expect(control("shared-list-link").value).toBe("");
  expect(page.status).toHaveBeenLastCalledWith("The link does not match", "error", undefined);

  vi.resetModules();
  page.controls.clear();
  await openPanel({}, { ...facts, authorLink: await seal(fileId), fileId });
  control("shared-list-show").click();
  await vi.waitFor(() =>
    expect(control("shared-list-link").value).toBe(`${page.data.origin}/l#${toBase64Url(secret)}`),
  );
});
