// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Uniform responses for the no-oracle endpoints (submission, withdrawal, the two email requests): every valid
 * request gets byte-identical bodies and headers and a response time padded to a fixed floor, so neither content
 * nor timing reveals whether this identity had signed before.
 */

export const UNIFORM_BODIES = {
  submission: JSON.stringify({
    status: "received",
    message: "Assinatura recebida.",
  }),
  withdrawal: JSON.stringify({
    status: "received",
    message: "Pedido recebido. Se assinou, a sua assinatura será retirada pelo autor.",
  }),
  email: JSON.stringify({ status: "queued" }),
} as const;

export type UniformKind = keyof typeof UNIFORM_BODIES;

/** Waits until `minimumResponseMilliseconds` have passed since `startedAtMilliseconds` (a `performance.now()` reading). */
export async function waitForFloor(startedAtMilliseconds: number, minimumResponseMilliseconds: number): Promise<void> {
  const remaining = minimumResponseMilliseconds - (performance.now() - startedAtMilliseconds);
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
}

/**
 * Takes the completed `outcome`, waits for the floor (`waitForFloor`), then returns either the fixed success
 * body or the error response. Errors are padded too, so a failure's timing says nothing about earlier requests.
 */
export async function uniformResponse<E extends string>(
  kind: UniformKind,
  startedAtMilliseconds: number,
  minimumResponseMilliseconds: number,
  outcome: { ok: true } | { ok: false; error: E },
  errorResponse: (error: E) => Response,
): Promise<Response> {
  await waitForFloor(startedAtMilliseconds, minimumResponseMilliseconds);
  if (!outcome.ok) return errorResponse(outcome.error);
  return new Response(UNIFORM_BODIES[kind], {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
