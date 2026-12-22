// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The Transport port in the browser: JSON over fetch, or a file as it is (a shared list's parts). Anonymous endpoints
 * are called with `credentials: "omit"` so no cookie travels with a submission, withdrawal or email-ticket request.
 */
import { isObject } from "@petitions/crypto";
import { noteIdentified } from "./identified.ts";
import { markSession } from "./session-mark.ts";
import { answerWork } from "./work.ts";

export { CodedError } from "./coded-error.ts";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** A library or transport rejection may be any JavaScript value. */
export function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** Runs `attempt` again while it is refused with one of `codes`, `times` tries in all (`retry` counts them). */
export async function retryOnCode<T>(
  codes: readonly string[],
  times: number,
  attempt: (retry: number) => Promise<T>,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt(retry);
    } catch (error) {
      if (retry + 1 >= times || !codes.includes(errorCode(error) ?? "")) throw error;
    }
  }
}

export interface Transport {
  request(
    path: string,
    init: {
      method: string;
      body?: unknown;
      anonymous: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
      work?: string;
    },
  ): Promise<unknown>;
}

export const fetchTransport: Transport = {
  async request(path, init) {
    let response: Response;
    // A file (a shared list's part) goes as it is and types itself; anything else goes as JSON text, if there is any.
    const body = init.body instanceof Blob ? init.body : JSON.stringify(init.body);
    const deadline = AbortSignal.timeout(init.timeoutMs ?? 30_000);
    try {
      response = await fetch(path, {
        method: init.method,
        // Anonymous endpoints without the cookie; the rest with it, fetch's default for this site.
        ...(init.anonymous && { credentials: "omit" as const }),
        cache: "no-store",
        signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
        headers: {
          ...(init.work ? { "x-work": init.work } : {}),
          ...(typeof body === "string" ? { "content-type": "application/json" } : {}),
        },
        body: body ?? null,
      });
    } catch {
      init.signal?.throwIfAborted();
      throw new ApiError("network", "", 0);
    }
    const payload: unknown = await response.json().catch(() => {
      // Every route answers JSON: a success that is not (a proxy's page) is no answer, so its outcome is unknown.
      if (response.ok) throw new ApiError("generic", "", response.status);
      return {};
    });
    if (!response.ok) {
      // Any body at all (JSON null, a list, a proxy's page): the status is what settlement reads.
      const fields = isObject(payload) ? payload : {};
      const text = (key: string) => (typeof fields[key] === "string" ? fields[key] : undefined);
      // Asked for a proof of work: once more, with it.
      const challenge = text("challenge");
      // Once: a second refusal, or a solver that cannot load, is a refusal like any other (nothing was done).
      if (challenge && !init.work) {
        const solved = await answerWork(challenge).catch(() => undefined);
        if (solved) return this.request(path, { ...init, work: solved });
      }
      throw new ApiError(text("error") ?? "generic", text("message") ?? "", response.status);
    }
    return payload;
  },
};

let transport: Transport = fetchTransport;

/**
 * Every request that carries the session cookie is an identified moment for this device. The cookie is
 * scoped to /api/, so a credentialed fetch of anything else (a petition's document) identifies no one.
 */
async function send(path: string, init: Parameters<Transport["request"]>[1]): Promise<unknown> {
  if (init.anonymous || !path.startsWith("/api/")) return transport.request(path, init);
  noteIdentified();
  // The same requests are where a session starts and where the site says there is none (`markSession`).
  try {
    const payload = await transport.request(path, init);
    const expiresAt = (payload as { sessionExpiresAt?: unknown } | null)?.sessionExpiresAt;
    if (typeof expiresAt === "string") markSession(expiresAt);
    return payload;
  } catch (error) {
    if (errorCode(error) === "session-needed") markSession(null);
    throw error;
  }
}

export function useTransport(next: Transport): void {
  transport = next;
}

/**
 * An answer that decides something, read only in the shape the site sends it. A success of any other shape (a
 * proxy's or a cache's JSON) is no answer: like a lost one, its outcome is unknown.
 */
export function decodeAnswer<T>(payload: unknown, decode: (fields: Record<string, unknown>) => T | undefined): T {
  const value = isObject(payload) ? decode(payload) : undefined;
  if (value === undefined) throw new ApiError("generic", "", 200);
  return value;
}

/** An anonymous request the site answers with its uniform body (`status`); any other success is no answer. */
export async function postUniform(path: string, body: unknown, status: "received" | "queued"): Promise<void> {
  const answer = await post<{ status?: unknown } | null>(path, body, true);
  if (answer?.status !== status) throw new ApiError("generic", "", 200);
}

export function get<T>(path: string, anonymous = false): Promise<T> {
  return send(path, { method: "GET", anonymous }) as Promise<T>;
}

export function post<T>(path: string, body: unknown, anonymous = false): Promise<T> {
  return send(path, {
    method: "POST",
    body,
    anonymous,
  }) as Promise<T>;
}

export function put<T>(path: string, body: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
  return send(path, {
    method: "PUT",
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(signal && { signal }),
    body,
    anonymous: false,
  }) as Promise<T>;
}

export function del<T>(path: string): Promise<T> {
  return send(path, {
    method: "DELETE",
    anonymous: false,
  }) as Promise<T>;
}

/** An error whose message is already in the page's language: a page's own notice, or a passkey problem. */
export class PageNotice extends Error {}

/**
 * Message for an error, in the page's language: the server's own words, else the words for its code (from the
 * server or from this browser's own checks), else the general words. A library's message is never shown.
 */
export function errorMessage(error: unknown, t: { t(key: string): string }): string {
  if ((error instanceof ApiError && error.message) || error instanceof PageNotice) return error.message;
  const code = errorCode(error);
  if (code && t.t(`error.${code}`) !== `error.${code}`) return t.t(`error.${code}`);
  if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError"))
    return t.t("auth.cancelled");
  return t.t("error.generic");
}
