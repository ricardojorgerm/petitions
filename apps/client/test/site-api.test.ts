// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Site API transport & error-wording invariants: timeouts, non-JSON/malformed responses, error codes, and message priority. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, errorCode, errorMessage, fetchTransport, PageNotice } from "../src/lib/site/api.ts";
import { submissionVerdict } from "../src/lib/signing/attempts.ts";
import { sendSubmission, SubmissionFailure } from "../src/lib/signing/complete.ts";
import type { SubmissionBody } from "../src/protocol/submission-body.ts";

const asBody = (fields: object) => fields as SubmissionBody;

afterEach(() => vi.unstubAllGlobals());

describe("fetchTransport timeouts & response decoding", () => {
  it("gives ordinary requests an AbortSignal and reports unresponsive requests as recoverable network errors", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", async (_path: unknown, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Response("{}", { headers: { "content-type": "application/json" } });
    });
    await fetchTransport.request("/api/clock", { method: "GET", anonymous: true });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);

    vi.stubGlobal(
      "fetch",
      (_path: unknown, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    await expect(
      fetchTransport.request("/api/submissions", { method: "POST", anonymous: true, timeoutMs: 10, body: {} }),
    ).rejects.toMatchObject({ code: "network", status: 0 });
  });

  it.each(["null", "[]", '"text"', '{"error":7,"message":null}'])(
    "keeps the status of a refusal whose body is %s",
    async (body) => {
      vi.stubGlobal("fetch", async () => new Response(body, { status: 503 }));
      await expect(
        fetchTransport.request("/api/submissions", { method: "POST", anonymous: true, body: {} }),
      ).rejects.toMatchObject({ code: "generic", message: "", status: 503 });
    },
  );

  it("treats non-JSON 200 proxy pages as unknown outcomes while reading normal JSON successes", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>Em manutenção</html>", { status: 200 }));
    const error = await sendSubmission(asBody({ ciphertext: "sealed" })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SubmissionFailure);
    expect((error as SubmissionFailure).cause).toBeInstanceOf(ApiError);
    expect(submissionVerdict(error, false)).toBe("unknown");

    vi.stubGlobal("fetch", async () => new Response('{"ok":true}', { status: 200 }));
    await expect(
      fetchTransport.request("/api/account/profile", { method: "DELETE", anonymous: false }),
    ).resolves.toEqual({ ok: true });
  });
});

describe("errorCode & errorMessage", () => {
  const words: Record<string, string> = {
    "error.generic": "Something went wrong.",
    "error.network": "No connection.",
    "error.root-expired": "The membership list changed. Try again.",
  };
  const t = { t: (key: string) => words[key] ?? key };

  it("reads error codes safely from arbitrary rejections", () => {
    for (const value of [null, undefined, 0, "network", {}, { code: 1 }]) expect(errorCode(value)).toBeUndefined();
    expect(errorCode({ code: "network" })).toBe("network");
  });

  it("prioritizes server wording and PageNotice, falling back to code translations then generic wording", () => {
    expect(errorMessage(Object.assign(new Error("root expired"), { code: "root-expired" }), t)).toBe(
      "The membership list changed. Try again.",
    );
    expect(errorMessage({ code: "root-expired" }, t)).toBe("The membership list changed. Try again.");
    expect(errorMessage(new ApiError("root-expired", "The server says why.", 409), t)).toBe("The server says why.");
    expect(errorMessage(Object.assign(new Error("x"), { code: "unworded" }), t)).toBe("Something went wrong.");
    expect(errorMessage(new ApiError("network", "", 0), t)).toBe("No connection.");
    expect(errorMessage(new TypeError("undefined is not a function"), t)).toBe("Something went wrong.");
    expect(errorMessage(new PageNotice("Save the draft first."), t)).toBe("Save the draft first.");
  });
});
