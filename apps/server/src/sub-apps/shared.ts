// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What the app's sub-apps share: how a sub-app is made (its log line for a server error, its not-found and error
 * answers), the security headers, the translator a request reads its messages from, and the API's guards for
 * writes, rates and body sizes. Each sub-app takes only the pieces its own routes need.
 */
import { Busy, ChallengesFull, negotiateLocale, ok } from "@petitions/core";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import type { RouterRoute } from "hono/types";
import type { ServerDependencies } from "../dependencies.ts";
import { OffThreadBusy } from "../off-thread.ts";
import { errorResponse, fromOwnOrigin, rateLimit, type AppEnvironment } from "../http.ts";
import { spentChallenges, workChallenge, workDone } from "../security/form-work.ts";
import {
  BODIES,
  guardedRate,
  isApiPath,
  isReadMethod,
  owesWork,
  routePolicy,
  type ApiTable,
} from "../security/route-policy.ts";

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  // Web Workers start from checked bytes, as blob: (workers/checked-worker.ts); 'self' is for the service workers.
  "worker-src 'self' blob:",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  // The web app manifest (icons for a home-screen shortcut).
  "manifest-src 'self'",
  // The bundled fonts, for images drawn on the device: share images and delivery lists.
  "font-src 'self'",
  "connect-src 'self' blob:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * A sub-app: a whole Hono app of its own, so the middleware it registers runs for its routes and no
 * others. A server error is logged with the method, route pattern and status only: no bodies, IPs, nullifiers or
 * request IDs.
 */
export function createSubApp(log: (line: string) => void): Hono<AppEnvironment> {
  const subApp = new Hono<AppEnvironment>();
  subApp.use("*", async (c, next) => {
    await next();
    // A thrown error is logged once, by onError below.
    if (c.res.status >= 500 && !c.error) log(`${c.req.method} ${c.req.routePath} ${c.res.status}`);
  });
  // The files' sub-app has no language to answer in.
  subApp.notFound((c) => (c.get("t") ? errorResponse(c, "not-found") : c.text("404", 404)));
  subApp.onError((error, c) => {
    if (error instanceof Busy || error instanceof OffThreadBusy) return errorResponse(c, "busy");
    // Only the API answers "busy" when no challenge can be issued; a page answers 500.
    if (error instanceof ChallengesFull && isApiPath(c.req.path)) return errorResponse(c, "busy");
    log(`${c.req.method} ${c.req.routePath} 500`);
    return c.get("t") ? errorResponse(c, "server-error") : c.text("500", 500);
  });
  return subApp;
}

/** A module's routes, in the order it registered them, added to the sub-app their paths belong to. */
export function addRoutes(subApp: Hono<AppEnvironment>, routes: readonly RouterRoute[]): void {
  for (const route of routes) subApp.on(route.method, route.path, route.handler);
}

export function securityHeaders(origin: string): MiddlewareHandler<AppEnvironment> {
  return async (c, next) => {
    await next();
    c.header("content-security-policy", CONTENT_SECURITY_POLICY);
    c.header("referrer-policy", "no-referrer");
    c.header("x-content-type-options", "nosniff");
    c.header("cross-origin-opener-policy", "same-origin");
    // Same-origin unless a route opened it (public preview images).
    if (!c.res.headers.has("cross-origin-resource-policy")) c.header("cross-origin-resource-policy", "same-origin");
    c.header("permissions-policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()");
    if (origin.startsWith("https://")) c.header("strict-transport-security", "max-age=63072000");
  };
}

/** The request's messages: in the language it asks for (`?lang`), the one it remembers, or its browser's. */
export function translate(dependencies: ServerDependencies): MiddlewareHandler<AppEnvironment> {
  const { site } = dependencies.config;
  return async (c, next) => {
    const cookieLocale = c.req.query("lang") ?? getCookie(c, "lang");
    const locale =
      cookieLocale && site.locales.includes(cookieLocale)
        ? cookieLocale
        : site.followBrowserLanguage === false
          ? site.defaultLocale
          : negotiateLocale(c.req.header("accept-language"), site.locales, site.defaultLocale);
    c.set("t", dependencies.translator(locale));
    c.set("errorPage", dependencies.errorPage);
    await next();
  };
}

const bodyOf = (c: Context<AppEnvironment>, table: ApiTable) => routePolicy(c, table)?.body ?? "json";

/** Check origin and address quota before looking up a session in storage. */
export function apiEntrance(dependencies: ServerDependencies, table: ApiTable): MiddlewareHandler<AppEnvironment> {
  const { origin } = dependencies.config.site;
  return async (c, next) => {
    if (!isReadMethod(c.req.method)) {
      if (!fromOwnOrigin(c, origin)) return errorResponse(c, "origin-invalid");
      const hasBody =
        Number(c.req.header("content-length") ?? "0") > 0 || c.req.header("transfer-encoding") !== undefined;
      if (hasBody && !(c.req.header("content-type") ?? "").startsWith(BODIES[bodyOf(c, table)].type))
        return errorResponse(c, "request-invalid");
    }
    const category = guardedRate(routePolicy(c, table), c.req.method);
    if (category) {
      const verdict = rateLimit(c, dependencies, category, { target: c.req.url });
      if (!verdict.ok) return errorResponse(c, verdict.error);
    }
    await next();
  };
}

/** After session verification, check account quota, proof of work and the route's body kind. */
export function apiGuards(dependencies: ServerDependencies, table: ApiTable): MiddlewareHandler<AppEnvironment>[] {
  const spent = spentChallenges();
  const onError = (c: Context<AppEnvironment>) => errorResponse(c, "request-too-large");
  const limits: Record<keyof typeof BODIES, MiddlewareHandler<AppEnvironment>> = {
    json: bodyLimit({ maxSize: BODIES.json.maxSize, onError }),
    part: async (c, next) => {
      const length = c.req.header("content-length");
      if (!length || !/^\d+$/.test(length) || Number(length) === 0) return errorResponse(c, "request-invalid");
      const bytes = Number(length);
      if (bytes > BODIES.part.maxSize) return onError(c);
      c.set("partBytes", bytes);
      return next();
    },
  };
  const accountPolicy = { "session-write": "session-write-account", upload: "upload-account" } as const;
  return [
    async (c, next) => {
      const category = guardedRate(routePolicy(c, table), c.req.method);
      const session = c.get("session");
      if ((category === "session-write" || category === "upload") && session) {
        const verdict = rateLimit(c, dependencies, accountPolicy[category], {}, { key: session.accountId });
        if (!verdict.ok) return errorResponse(c, verdict.error);
      }
      await next();
    },
    // Proof of work for an anonymous route or one whose row asks for it, after the address limit, at the bits the
    // client's ladder owes (an anonymous policy counts it once passed); refused with a fresh challenge.
    async (c, next) => {
      const row = routePolicy(c, table);
      if (!owesWork(row)) return next();
      const policy = row?.own;
      const [, challenge, counter] = /^(.+)\.(\d{1,12})$/.exec(c.req.header("x-work") ?? "") ?? [];
      const verdict = policy ? rateLimit(c, dependencies, policy, { mode: "peek" }) : ok(0);
      const beforeWork = () => rateLimit(c, dependencies, "work").ok;
      if (await workDone(dependencies, c.req.path, { challenge, counter, verdict, beforeWork, spent })) {
        if (policy) rateLimit(c, dependencies, policy, { mode: "done" });
        return next();
      }
      return errorResponse(c, "work-needed", { challenge: await workChallenge(dependencies, c.req.path, verdict) });
    },
    (c, next) => limits[bodyOf(c, table)](c, next),
  ];
}
