// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, get, post, useTransport, fetchTransport } from "../src/lib/site/api.ts";
import { markSession, hasUnexpiredSessionMark } from "../src/lib/site/session-mark.ts";
import { accountInThisBrowser } from "../src/lib/account/index.ts";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  useTransport(fetchTransport);
});

const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();

it("holds a session until the time the site gave, and no longer", () => {
  expect(hasUnexpiredSessionMark()).toBe(false);
  markSession(inAnHour());
  expect(hasUnexpiredSessionMark()).toBe(true);
  expect(hasUnexpiredSessionMark(Date.now() + 3_600_001)).toBe(false);
  // Only a timestamp is kept.
  expect([...store.values()]).toEqual([expect.stringMatching(/^\d+$/)]);
  markSession(null);
  expect(hasUnexpiredSessionMark()).toBe(false);
  markSession("not a time");
  expect(hasUnexpiredSessionMark()).toBe(false);
});

it("is no session when the browser refuses storage", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  });
  expect(() => markSession(inAnHour())).not.toThrow();
  expect(() => markSession(null)).not.toThrow();
  expect(hasUnexpiredSessionMark()).toBe(false);
});

it("follows the site's answers: a session that starts, and the answer that there is none", async () => {
  const answers: (() => unknown)[] = [];
  useTransport({ request: async () => answers.shift()!() });
  const refuse = (code: string) => () => {
    throw new ApiError(code, "", 401);
  };

  answers.push(() => ({ accountId: "a", sessionExpiresAt: inAnHour() }));
  await post("/api/auth/login", {});
  expect(hasUnexpiredSessionMark()).toBe(true);

  // Other refusals say nothing about the session; a recent check that is too old still has one.
  answers.push(refuse("session-stale"), () => ({ credentials: [] }));
  await expect(post("/api/account/credentials", {})).rejects.toMatchObject({ code: "session-stale" });
  await get("/api/account");
  expect(hasUnexpiredSessionMark()).toBe(true);

  answers.push(refuse("session-needed"));
  await expect(get("/api/account")).rejects.toMatchObject({ code: "session-needed" });
  expect(hasUnexpiredSessionMark()).toBe(false);

  // An anonymous request never carries the cookie, so its answer is never read as the session's.
  answers.push(() => ({ sessionExpiresAt: inAnHour() }));
  await post("/api/submissions", {}, true);
  expect(hasUnexpiredSessionMark()).toBe(false);
});

it("knows an account is in this browser without asking the site, as the signing page must", async () => {
  let requests = 0;
  useTransport({
    request: async () => {
      requests++;
      return {};
    },
  });
  expect(await accountInThisBrowser()).toBe(false);
  markSession(inAnHour());
  expect(await accountInThisBrowser()).toBe(true);
  expect(requests).toBe(0);
});
