// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What a browser or proxy may keep of an answer. A route's row (security/route-policy.ts) names its policy; a
 * handler names only what the row cannot know (a full log page is `immutable`) and the validator of its answer.
 */
import { brotliCompressSync, constants } from "node:zlib";
import type { Handler, MiddlewareHandler } from "hono";
import { floorToSlot, minutesFrom } from "@petitions/core";
import { publicReadContext, type ServerDependencies } from "./dependencies.ts";
import { actualNow, type AppContext, type AppEnvironment } from "./http.ts";
import type { CachePolicy } from "./security/route-policy.ts";

const FIXED_POLICIES = {
  immutable: "public, max-age=31536000, immutable",
  revalidate: "no-cache",
  noStore: "no-store",
} as const;

/** A file kept in memory and compressed once. A browser keeps it for a year when its address names this `version` (`?v=`). */
export function keptFile(content: string | Uint8Array, type: string, version: string): Handler<AppEnvironment> {
  const answer = keptBody(content, type, constants.BROTLI_MAX_QUALITY);
  return (c) => {
    c.header("cache-control", c.req.query("v") === version ? FIXED_POLICIES.immutable : "public, max-age=3600");
    return answer(c);
  };
}

/** The answer with `content`, compressed on the first request that takes it so. */
export function keptBody(content: string | Uint8Array, type: string, quality: number) {
  const plain = Buffer.from(content);
  let compressed: Buffer<ArrayBuffer> | undefined;
  return (c: AppContext): Response => {
    c.header("content-type", type);
    c.header("vary", "Accept-Encoding", { append: true });
    if (!/\bbr\b/.test(c.req.header("accept-encoding") ?? "")) return c.body(plain);
    c.header("content-encoding", "br");
    compressed ??= brotliCompressSync(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: quality } });
    return c.body(compressed);
  };
}

/** `untilSlot` lasts until the next slot boundary of the real clock: a publication's stands still for a slot. */
export function setCachePolicy(c: AppContext, policy: CachePolicy, dependencies: ServerDependencies): void {
  if (policy !== "untilSlot") {
    c.header("cache-control", FIXED_POLICIES[policy]);
    return;
  }
  // The slot length of the published context, on a public read.
  const { slotMinutes } = publicReadContext(dependencies).settings();
  const now = actualNow(dependencies);
  const boundary = minutesFrom(floorToSlot(now, slotMinutes), slotMinutes);
  const seconds = Math.max(1, Math.ceil((boundary.getTime() - now.getTime()) / 1000));
  c.header("cache-control", `public, max-age=${seconds}`);
}

/**
 * Whether an If-None-Match header names `etag` (RFC 9110 §13.1.2, weak comparison): a proxy that compresses a
 * response marks its tag weak (`W/"…"`), and a requester may send several, or `*`.
 */
export const etagMatches = (header: string | undefined, etag: string): boolean =>
  header?.trim() === "*" || header?.match(/"[^"]*"/g)?.includes(etag.replace(/^W\//, "")) === true;

/** Tags the answer with `validator`, and says whether the requester holds it: then 304, before any costly read. */
export function alreadyHeld(c: AppContext, validator: string): boolean {
  const etag = `"${validator}"`;
  c.header("etag", etag);
  return etagMatches(c.req.header("if-none-match"), etag);
}

/**
 * Gives an answer its route's policy unless its handler named one. An answer that sets a cookie, and a refused
 * one of a route with a policy, are never kept.
 */
export function cachePolicy(
  dependencies: ServerDependencies,
  policyOf: (c: AppContext) => CachePolicy | undefined,
): MiddlewareHandler<AppEnvironment> {
  return async (c, next) => {
    await next();
    if (c.res.headers.has("set-cookie")) {
      setCachePolicy(c, "noStore", dependencies);
      return;
    }
    const policy = policyOf(c);
    if (!policy || c.res.headers.has("cache-control")) return;
    setCachePolicy(c, c.res.status < 400 ? policy : "noStore", dependencies);
  };
}
