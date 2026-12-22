// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * How the monitor reads the site under check: every request bounded in time and never redirected, every
 * answer bounded in size, and a public log read page by page to its explicit end.
 */
import { isAbsenceAnswer } from "@petitions/core/public-rules";
import type { MonitorOptions } from "./run.ts";

/** Pages of one log this monitor will follow, and bytes of one answer it will hold: JSON, and a built file. */
const MAX_LOG_PAGES = 200_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 512 * 1024 * 1024;

/**
 * Reads a public log in its fixed pages to the end: follows `next` until it is null. Only that explicit end
 * marker ends the log: a missing marker, or an empty page that points on, is a malformed answer, never taken
 * for the end of the log.
 */
export async function readWholeLog<T>(
  get: <R>(path: string) => Promise<R>,
  path: string,
  maxPages = MAX_LOG_PAGES,
): Promise<T[]> {
  const entries: T[] = [];
  for (let page = 0; ;) {
    // A log that never ends is a server keeping the monitor busy, not a log.
    if (page === maxPages) throw new Error(`${path}: more than ${maxPages} pages`);
    const response = await get<{ entries: T[]; next?: number | null }>(
      `${path}${path.includes("?") ? "&" : "?"}page=${page}`,
    );
    entries.push(...response.entries);
    if (response.next === null) return entries;
    if (response.next !== page + 1) throw new Error(`${path}: page ${page} points to ${String(response.next)}`);
    if (response.entries.length === 0) throw new Error(`${path}: page ${page} is empty but points to ${page + 1}`);
    page = response.next;
  }
}

/**
 * Every request the monitor makes. The server is the thing under check: one that stops answering must not
 * hold the run for ever, and one that redirects must not be followed to another origin's answers. The limit
 * is long enough for the largest file served (the prover key) on a slow line; a probe passes its own.
 */
export function request(options: MonitorOptions, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${options.site}${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    ...init,
  });
}

/**
 * An answer's body, read only up to `limit` bytes: the server under check does not get to fill the
 * monitor's memory. The stated length is not trusted; the bytes are counted as they arrive.
 */
export async function readBody(response: Response, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  for (let size = 0; reader;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`answer is longer than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
export const readJson = async (response: Response): Promise<unknown> =>
  JSON.parse((await readBody(response, MAX_JSON_BYTES)).toString("utf8"));

/**
 * A petition document as the site answers for it: `served` is undefined only on the site's own word that the petition
 * is absent (`isAbsenceAnswer`). A failed request, any other answer or an unreadable body is "unreadable", which no
 * check may take for a removal.
 */
export async function readDocument<T>(
  options: MonitorOptions,
  path: string,
): Promise<{ served: T | undefined } | { unreadable: string }> {
  try {
    const response = await request(options, path);
    if (response.ok) return { served: (await readJson(response)) as T };
    const body = await readJson(response).catch(() => undefined);
    return isAbsenceAnswer(response.status, body) ? { served: undefined } : { unreadable: `HTTP ${response.status}` };
  } catch (error) {
    return { unreadable: error instanceof Error ? error.message : "request failed" };
  }
}
