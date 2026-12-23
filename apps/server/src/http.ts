// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * HTTP helpers: typed app environment, JSON bodies validated with zod,
 * error responses with plain-language messages, base64url fields, and the
 * client address that rate limits count.
 */
import type { Context, MiddlewareHandler } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { BlockList, isIP } from "node:net";
import type { z } from "zod";
import {
  MAX_BLOBS_PER_ACCOUNT,
  MAX_CHANGES_PER_DAY,
  MAX_CREDENTIALS_PER_ACCOUNT,
  ERROR_STATUS,
  ERROR_WORDS,
  type CoreContext,
  type ErrorCode,
  type PetitionRow,
  type Session,
  type Translator,
} from "@petitions/core";
import {
  rateSubject,
  type RateLimiter,
  type RateLimitEndpoint,
  type RateOptions,
  type RateSubject,
  type RateVerdict,
} from "./security/rate-limit.ts";

/** The finished page that says `message`, in the language of `t`. */
export type ErrorPage = (t: Translator, message: string) => string;

export interface AppEnvironment {
  Bindings: HttpBindings;
  /** `demoNotice`: on the public site, whether a page shows the demo banner (sub-apps/public.ts). */
  Variables: {
    t: Translator;
    session: Session | undefined;
    demoNotice: boolean;
    partBytes: number;
    errorPage: ErrorPage | undefined;
  };
}

export type AppContext = Context<AppEnvironment>;

/** The account's routes, behind `requireSession`: a handler always has a session. */
export interface SignedInEnvironment extends AppEnvironment {
  Variables: Omit<AppEnvironment["Variables"], "session"> & { session: Session };
}
export type SignedInContext = Context<SignedInEnvironment>;

/** An author route under `/petitions/:id/`: also the session's own petition (`routes/api/author.ts`). */
export interface AuthorEnvironment extends SignedInEnvironment {
  Variables: SignedInEnvironment["Variables"] & { petition: PetitionRow };
}

/** What the helpers below need of a context, whatever variables its sub-app declares. */
export type RequestContext = Pick<AppContext, "req" | "env" | "header" | "json" | "html"> & {
  get(key: "t"): Translator;
  get(key: "errorPage"): ErrorPage | undefined;
};

export const requireSession: MiddlewareHandler<AppEnvironment> = async (c, next) =>
  c.get("session") ? next() : errorResponse(c, "session-needed");

export { base64url, bytes } from "@petitions/core";

/**
 * The `?page=` of a fixed public page: page `k` holds the same entries for everyone, so a
 * request says nothing finer about a device than which page it needs. Undefined when malformed.
 */
export function pageParam(c: RequestContext): number | undefined {
  const text = c.req.query("page") ?? "0";
  return /^\d{1,9}$/.test(text) ? Number(text) : undefined;
}

/**
 * The real time, also on a public read, whose context's clock is a publication's: it stands at the last cutoff
 * for a whole slot. `actualClock` is the server's own clock (start.ts).
 */
export const actualNow = (dependencies: { context: CoreContext; actualClock?: CoreContext["clock"] | undefined }) =>
  (dependencies.actualClock ?? dependencies.context.clock).now();

/** The ceiling a "full" refusal names (`{limit}` in its message), so the message says what the code holds to. */
const LIMITS: Readonly<Record<string, { limit: number }>> = {
  "blobs-full": { limit: MAX_BLOBS_PER_ACCOUNT },
  "credentials-full": { limit: MAX_CREDENTIALS_PER_ACCOUNT },
  "changes-full": { limit: MAX_CHANGES_PER_DAY },
};

/**
 * A refusal in the one shape every route answers: its code, its words and its status (`ERROR_STATUS`). `of` is what
 * was refused (a draft, a goal change), where the refusal has words for each; `extra` adds fields (a fresh challenge).
 * A browser that opens the address gets its words as a page.
 */
export function errorResponse(
  c: RequestContext,
  error: ErrorCode,
  { of, ...extra }: { of?: string; challenge?: string } = {},
): Response {
  const t = c.get("t");
  const words = ERROR_WORDS[error] ?? `error.${error}`;
  const key = [`${words}.${of}`, words].find((key) => t.t(key) !== key) ?? "error.generic";
  const message = t.t(key, LIMITS[error]);
  const page = c.req.header("accept")?.includes("text/html") && c.get("errorPage")?.(t, message);
  if (!page) return c.json({ error, message, ...extra }, ERROR_STATUS[error]);
  c.header("cache-control", "no-store");
  return c.html(page, ERROR_STATUS[error]);
}

/** The value of x-robots-tag for an answer that is not for search engines. */
export const NO_INDEX = "noindex, nofollow";

/** Whether a request was sent by this site's own pages: browsers send Origin on every request but a GET or HEAD. */
export const fromOwnOrigin = (c: RequestContext, origin: string) => c.req.header("origin") === origin;

/**
 * Whether a form was posted from this site's own page: by its Origin, or by Fetch Metadata where the browser
 * sends Origin as "null" for a same-origin navigation.
 */
export const postedFromOwnPage = (c: RequestContext, origin: string) =>
  fromOwnOrigin(c, origin) ||
  (c.req.header("origin") === "null" &&
    c.req.header("sec-fetch-site") === "same-origin" &&
    c.req.header("sec-fetch-mode") === "navigate");

/** The request body as JSON that `schema` accepts, or `undefined` when it is not JSON or the schema refuses it. */
export async function readJson<T extends z.ZodType>(c: RequestContext, schema: T): Promise<z.infer<T> | undefined> {
  try {
    const parsed = schema.safeParse(await c.req.json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The last address in `X-Forwarded-For`, which is the one the trusted proxy wrote: the client's, as that
 * proxy saw it. Some proxies add the port (`192.0.2.9:4711`, `[2001:db8::1]:4711`), which is no part of who
 * the client is. An empty last entry (a trailing comma) is skipped, not read as "no header".
 */
export function forwardedAddress(header: string | undefined): string | undefined {
  const last = header
    ?.split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .at(-1);
  if (!last) return undefined;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(last);
  if (bracketed) return bracketed[1];
  return /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(last) ? last.slice(0, last.lastIndexOf(":")) : last;
}

/**
 * Loopback, private, link-local and shared (CGNAT) ranges: where a reverse proxy in front of the app sits.
 * IPv4-mapped IPv6 forms of the IPv4 ranges match too.
 */
const PROXY_NETWORKS = new BlockList();
for (const [network, prefix] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
  ["100.64.0.0", 10],
] as const)
  PROXY_NETWORKS.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const)
  PROXY_NETWORKS.addSubnet(network, prefix, "ipv6");

/**
 * Which connections may say whose request it is: none; any on a loopback or private address (`true`); or only
 * the proxies the operator lists, so another host on the same private network counts as itself.
 */
export type ProxyTrust = boolean | BlockList;

/** The proxies an operator lists in TRUST_PROXY: addresses, or networks as address/prefix. */
export function proxyList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix, ...rest] = entry.split("/");
    const family = isIP(address);
    const widest = family === 6 ? 128 : 32;
    const bits = prefix === undefined ? widest : /^\d{1,3}$/.test(prefix) ? Number(prefix) : Number.NaN;
    if (family === 0 || rest.length > 0 || !(bits >= 0 && bits <= widest))
      throw new Error(`TRUST_PROXY: "${entry}" is not an address or a network (address/prefix)`);
    list.addSubnet(address, bits, family === 6 ? "ipv6" : "ipv4");
  }
  return list;
}

/** Whether `trust` lets a connection from `peer` say whose request it is. */
function trusts(trust: ProxyTrust, peer: string | undefined): boolean {
  if (trust === false || peer === undefined) return false;
  const family = isIP(peer);
  return family !== 0 && (trust === true ? PROXY_NETWORKS : trust).check(peer, family === 6 ? "ipv6" : "ipv4");
}

/**
 * The address a rate limit counts. `X-Forwarded-For` is read only when the connection comes from a trusted proxy
 * (a loopback or private address, or one the operator lists), so a client reaching the app port directly cannot pick
 * its own subject. Without a socket there is no peer to trust, so the header is ignored too.
 */
export function clientAddress(c: RequestContext, trustProxy: ProxyTrust): RateSubject {
  const peer = c.env?.incoming?.socket?.remoteAddress;
  const forwarded = trusts(trustProxy, peer) ? forwardedAddress(c.req.header("x-forwarded-for")) : undefined;
  return rateSubject(forwarded ?? peer ?? "unknown");
}

/**
 * Holds this request's client (`clientAddress`, or `subject`) to `policy` (security/rate-limit.ts). A refusal
 * carries `Retry-After`, the same for every policy so a front-end proxy can act on it: the burst's minute, or the
 * seconds until the day's keys change (midnight UTC).
 */
export function rateLimit(
  c: RequestContext,
  { rateLimiter, trustProxy }: { rateLimiter: RateLimiter<RateLimitEndpoint>; trustProxy: ProxyTrust },
  policy: RateLimitEndpoint,
  options?: RateOptions,
  subject: RateSubject = clientAddress(c, trustProxy),
): RateVerdict {
  const verdict = rateLimiter.allow(policy, subject, options);
  if (verdict.ok) return verdict;
  const untilMidnight = 86_400 - (Math.floor(Date.now() / 1000) % 86_400);
  c.header("retry-after", verdict.error === "rate-limited" ? "60" : String(untilMidnight));
  return verdict;
}
