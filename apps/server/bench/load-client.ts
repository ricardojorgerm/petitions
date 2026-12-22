// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The load benchmark's browsers, in a thread of their own so that their work never shows in the server
 * thread's measurements. Run as a worker with a `LoadRequest`; posts one `LoadResult` and ends.
 */
import { parentPort, workerData } from "node:worker_threads";

/** `clients` send one after another's answer; `perSecond` sends at that rate whatever the answers do. */
export type LoadPace = { clients: number } | { perSecond: number };

export interface LoadRequest {
  /** Where the bodies go, in turn. */
  targets: readonly string[];
  /** The site's origin, which a browser's request carries. */
  origin: string;
  bodies: readonly string[];
  pace: LoadPace;
}

export interface LoadAnswer {
  /** "accepted", the HTTP status and error code of a refusal, or "no answer" with why (`ANSWER_TIMEOUT_MS` at most). */
  outcome: string;
  ms: number;
}

export interface LoadResult {
  /** From the first request sent to the last answer. */
  seconds: number;
  answers: LoadAnswer[];
}

const ANSWER_TIMEOUT_MS = 120_000;

async function send(request: LoadRequest, index: number): Promise<LoadAnswer> {
  const started = performance.now();
  let outcome: string;
  try {
    const response = await fetch(request.targets[index % request.targets.length]!, {
      method: "POST",
      headers: { origin: request.origin, "content-type": "application/json" },
      body: request.bodies[index]!,
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
    const text = await response.text();
    outcome = response.ok ? "accepted" : `${response.status} ${errorCode(text)}`;
  } catch (error) {
    outcome = `no answer (${failureOf(error)})`;
  }
  return { outcome, ms: performance.now() - started };
}

/** Why a request got no answer: the system's code for a failed connection, or the error's name. */
function failureOf(error: unknown): string {
  const { name, cause } = error as { name?: string; cause?: { code?: string } };
  return cause?.code ?? name ?? "error";
}

function errorCode(body: string): string {
  try {
    return String((JSON.parse(body) as { error?: unknown }).error ?? "");
  } catch {
    return "";
  }
}

async function run(request: LoadRequest): Promise<LoadResult> {
  const { bodies, pace } = request;
  const started = performance.now();
  let answers: LoadAnswer[];
  if ("clients" in pace) {
    answers = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: pace.clients }, async () => {
        while (next < bodies.length) answers.push(await send(request, next++));
      }),
    );
  } else {
    const sent = bodies.map(async (_, index) => {
      const due = started + (index * 1000) / pace.perSecond;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, due - performance.now())));
      return send(request, index);
    });
    answers = await Promise.all(sent);
  }
  return { seconds: (performance.now() - started) / 1000, answers };
}

parentPort!.postMessage(await run(workerData as LoadRequest));
