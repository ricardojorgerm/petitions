// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { scryptSync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { FORM_WORK, meetsWork, solveWork } from "@petitions/crypto/work";
import { post } from "../src/lib/site/api.ts";

afterEach(() => vi.unstubAllGlobals());

/** A challenge in the server's spelling, asking `bits`. */
const challengeOf = (bits: number) => `29000000.${bits}.${"A".repeat(16)}.${"A".repeat(43)}`;

/**
 * A page naming the solver bundle: loading it runs the bundle, which leaves its solver on the window, unless
 * the first `failures` loads fail (a network error).
 */
function pageWithSolver(failures = 0) {
  const window: { petitionsSolver?: typeof solveWork } = {};
  vi.stubGlobal("window", window);
  const asset = { dataset: { src: "/static/build/form-work.js", integrity: "sha384-x" } as Record<string, string> };
  vi.stubGlobal("document", {
    documentElement: { lang: "en" },
    getElementById: () => (window.petitionsSolver ? null : asset),
    createElement: () => {
      const listeners: Record<string, () => void> = {};
      return {
        listeners,
        addEventListener: (type: string, listener: () => void) => (listeners[type] = listener),
        remove: () => {},
      };
    },
    head: {
      append(script: { listeners: Record<string, () => void>; onload?: () => void; onerror?: () => void }) {
        if (failures-- > 0) return (script.listeners["error"] ?? script.onerror)?.();
        window.petitionsSolver = solveWork;
        (script.listeners["load"] ?? script.onload)?.();
      },
    },
  });
  Object.assign(asset, { remove: () => {} });
}

it("sends a request again, once, with the proof of work its refusal asked for", async () => {
  pageWithSolver();
  const challenge = challengeOf(3);
  const sent: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("x-work"));
    return sent.length === 1
      ? Response.json({ error: "work-needed", message: "", challenge }, { status: 429 })
      : Response.json({ ok: true });
  });
  expect(await post("/api/submissions", {}, true)).toEqual({ ok: true });
  expect(sent).toHaveLength(2);
  expect(sent[0]).toBeNull();
  expect(sent[1]!.startsWith(`${challenge}.`)).toBe(true);
  const counter = sent[1]!.slice(challenge.length + 1);
  const { N, r, p, dkLen } = FORM_WORK;
  expect(meetsWork(scryptSync(challenge, counter!, dkLen, { N, r, p }), 3)).toBe(true);
});

it("answers a second refusal with the refusal, not another try", async () => {
  // A page of its own: the solver this module loaded for the last page is not on this one.
  vi.resetModules();
  const { post } = await import("../src/lib/site/api.ts");
  const { requestEmail, submissionVerdict } = await import("../src/lib/signing/attempts.ts");
  const { SubmissionFailure } = await import("../src/lib/signing/complete.ts");
  pageWithSolver();
  let calls = 0;
  vi.stubGlobal("fetch", async () => {
    calls++;
    return Response.json({ error: "work-needed", message: "", challenge: challengeOf(0) }, { status: 429 });
  });
  const refused = await post("/api/submissions", {}, true).catch((error: unknown) => error);
  expect(refused).toMatchObject({ code: "work-needed" });
  expect(calls).toBe(2);
  // Refused before its route: nothing was done, and the request can be made again.
  expect(submissionVerdict(new SubmissionFailure(refused), false)).toBe("transient");
  let forgotten = false;
  await requestEmail("/api/tickets/guest-email", {}, async () => void (forgotten = true)).catch(() => undefined);
  expect(forgotten).toBe(true);
});

it("tries a failed solver load once more at once, and loads it again for a later request", async () => {
  vi.resetModules();
  const { post } = await import("../src/lib/site/api.ts");
  const { EMAIL, refusal } = await import("../src/lib/signing/attempts.ts");
  // Both tries of the first request fail.
  pageWithSolver(2);
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) =>
    new Headers(init.headers).get("x-work")
      ? Response.json({ ok: true })
      : Response.json({ error: "work-needed", message: "", challenge: challengeOf(0) }, { status: 429 }),
  );
  const answer = () => post("/api/submissions", {}, true).catch((error: unknown) => error);
  // Without its solver the request was never made again: as definite a refusal as a second one.
  expect(refusal(EMAIL, await answer())).toBeTruthy();
  expect(await answer()).toEqual({ ok: true });
});
