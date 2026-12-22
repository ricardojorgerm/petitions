// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, expect, it, vi } from "vitest";
import { ApiError, fetchTransport, useTransport } from "../src/lib/site/api.ts";
import { sendSubmission, SubmissionFailure } from "../src/lib/signing/complete.ts";
import { submissionVerdict } from "../src/lib/signing/attempts.ts";
import type { SubmissionBody } from "../src/protocol/submission-body.ts";

/** A partial body, enough for the transport, which neither reads nor checks the fields. */
const asBody = (fields: object) => fields as SubmissionBody;

/** Fails as a request that left this browser, for an answer with `fields`. */
async function failsAfterSending(submission: Promise<unknown>, fields: object): Promise<void> {
  const error = await submission.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(SubmissionFailure);
  expect((error as SubmissionFailure).cause).toMatchObject(fields);
}

/** The site's answer to an accepted submission. */
const received = { status: "received", message: "Assinatura recebida." };

afterEach(() => {
  useTransport(fetchTransport);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ["epoch-not-redeemable", 400, "final"],
  ["rate-limited", 429, "unknown"],
])(
  "judges a %s answer after busy as a retry's: only a refusal after the exact-retry lookup settles it",
  async (code, status, outcome) => {
    vi.useFakeTimers();
    const request = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("busy", "", 503))
      .mockRejectedValueOnce(new ApiError(code, "", status));
    useTransport({ request });
    const failure = sendSubmission(asBody({ ciphertext: "sealed" })).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error = await failure;
    expect(error).toBeInstanceOf(SubmissionFailure);
    expect((error as SubmissionFailure).cause).toMatchObject({ code });
    expect(submissionVerdict(error, false)).toBe(outcome);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("keeps the exact request available through the automatic recovery window", async () => {
  vi.useFakeTimers();
  const started = Date.now();
  const request = vi.fn<import("../src/lib/site/api.ts").Transport["request"]>(async () => {
    if (Date.now() - started < 36_000) throw new ApiError("busy", "", 503);
    return received;
  });
  useTransport({ request });
  const submission = sendSubmission(asBody({ ciphertext: "sealed" }));
  await vi.runAllTimersAsync();
  await submission;
  expect(request).toHaveBeenCalledTimes(5);
  for (const call of request.mock.calls) expect(call).toEqual(request.mock.calls[0]);
});

/** The real transport over a stubbed network: the server answers `responses` in turn, then the last one. */
function serverAnswering(...responses: { status: number; body: unknown }[]) {
  const sent: { body: string; credentials: string | undefined }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_path: string, init: RequestInit) => {
      sent.push({ body: String(init.body), credentials: init.credentials });
      const { status, body } = responses[Math.min(sent.length, responses.length) - 1]!;
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return sent;
}

it("turns the server's 503 busy into a retry of the same canonical bytes, without cookies", async () => {
  vi.useFakeTimers();
  const sent = serverAnswering({ status: 503, body: { error: "busy" } }, { status: 200, body: { status: "received" } });
  // Keys out of order: every attempt must carry the canonical form.
  const submission = sendSubmission(asBody({ proof: { points: ["p"] }, ciphertext: "sealed" }));
  await vi.runAllTimersAsync();
  await submission;
  expect(sent).toEqual([
    { body: '{"ciphertext":"sealed","proof":{"points":["p"]}}', credentials: "omit" },
    { body: '{"ciphertext":"sealed","proof":{"points":["p"]}}', credentials: "omit" },
  ]);
});

it("gives up after five busy answers and reports the request as sent", async () => {
  vi.useFakeTimers();
  const sent = serverAnswering({ status: 503, body: { error: "busy" } });
  const result = failsAfterSending(sendSubmission(asBody({ ciphertext: "sealed" })), { code: "busy", status: 503 });
  await vi.runAllTimersAsync();
  await result;
  expect(sent).toHaveLength(5);
  expect(new Set(sent.map(({ body }) => body)).size).toBe(1);
});

it("does not retry other refusals, and reports them as sent", async () => {
  vi.useFakeTimers();
  const sent = serverAnswering({ status: 409, body: { error: "ticket-spent" } });
  const result = failsAfterSending(sendSubmission(asBody({ ciphertext: "sealed" })), { code: "ticket-spent" });
  await vi.runAllTimersAsync();
  await result;
  expect(sent).toHaveLength(1);
});

it("reads only the site's own answer as an accepted submission; any other success leaves the outcome unknown", async () => {
  // A proxy or a cache answering in the site's place with some JSON of its own: not a receipt.
  for (const answer of [{}, { status: "queued" }, null, []]) {
    useTransport({ request: async () => answer });
    await failsAfterSending(sendSubmission(asBody({ ciphertext: "sealed" })), { code: "generic" });
  }
  useTransport({ request: async () => ({ status: "received", message: "Assinatura recebida." }) });
  await expect(sendSubmission(asBody({ ciphertext: "sealed" }))).resolves.toBe("received");
});
