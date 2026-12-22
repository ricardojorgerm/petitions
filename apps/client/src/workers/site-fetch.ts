// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A request to the site, from a page or a worker. A worker runs from checked bytes (checked-worker.ts), not from an
 * address of the site, so a path is resolved against the site's origin here.
 */
export const siteFetch = (path: string, init?: RequestInit): Promise<Response> => fetch(new URL(path, origin), init);

/** A read of public data: never with this browser's cookies, and given up once `timeoutMs` passes. */
export const publicFetch = (path: string, timeoutMs = 30_000): Promise<Response> =>
  siteFetch(path, { credentials: "omit", signal: AbortSignal.timeout(timeoutMs) });
