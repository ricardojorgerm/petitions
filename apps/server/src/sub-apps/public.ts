// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public site: the anonymous API, a module's other routes and the pages. It never reads the session: a request
 * here carries the cookie (its path is /api/) and still says nothing about an account. Reads, and the reveal of an
 * author's contact, run inside the published snapshot; only a page a person opens may set the language cookies.
 */
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import type { Context, Hono, Next } from "hono";
import { COMPLETENESS_HEADERS } from "@petitions/core/public-rules";
import type { RouterRoute } from "hono/types";
import { publicReads, type ServerDependencies } from "../dependencies.ts";
import { errorResponse, NO_INDEX, rateLimit, type AppEnvironment } from "../http.ts";
import { cachePolicy } from "../public-response.ts";
import {
  familyTarget,
  isApiPath,
  isReadMethod,
  routePolicy,
  siteCachePolicy,
  SITE_API,
  sitePages,
  type ApiTable,
  type PageRoute,
} from "../security/route-policy.ts";
import { keptPages } from "../kept-pages.ts";
import { signingRoutes } from "../routes/api/signing.ts";
import { groupRoutes } from "../routes/api/groups.ts";
import { slugRoutes } from "../routes/api/slugs.ts";
import { publicRoutes } from "../routes/api/public.ts";
import { pageRoutes } from "../routes/pages.ts";
import { sharedListRoutes } from "../routes/api/shared-lists.ts";
import { addRoutes, apiEntrance, apiGuards, createSubApp, securityHeaders, translate } from "./shared.ts";

/** The pages whose POST reveals an author's contact: a read, so it runs inside the snapshot too. */
const CONTACT_PATHS = ["/:slug/autor/contacto", "/u/:handle/contacto"];

export function publicApp(
  dependencies: ServerDependencies,
  log: (line: string) => void,
  moduleRoutes: readonly RouterRoute[],
): Hono<AppEnvironment> {
  const { config } = dependencies;
  const { origin } = config.site;
  const app = createSubApp(log);
  const pages = sitePages(dependencies.region.guidePath);
  app.use("*", securityHeaders(origin));
  app.use("*", translate(dependencies));

  app.use("*", async (c, next) => {
    // The demo banner's "Hide" link hides it, then a cookie for this browser session only (nothing else stored).
    const hideDemoNotice = c.req.query("aviso") === "fechar";
    c.set("demoNotice", config.site.demo === true && !hideDemoNotice && getCookie(c, "demo-notice") !== "hidden");
    // The API has its own guards, and never answers with a cookie here.
    if (isApiPath(c.req.path)) return next();
    // Only a page a person opens sets a preference cookie. Images, the manifest and other cacheable files (a
    // `file` row) take ?lang for their content only.
    const row: PageRoute = routePolicy(c, pages) ?? {};
    const isDocumentRequest = c.req.method === "GET" && !row.file;
    // A page is drawn from the database on every request (HEAD too), and an image on request: each counts under
    // the pages' policy and its family's (its row in route-policy.ts).
    const read = isReadMethod(c.req.method);
    const family = read ? row.family : undefined;
    const search = new URL(c.req.url).search;
    for (const [policy, target] of [
      ...(read && !row.file ? [["page", c.req.url] as const] : []),
      ...(family ? [[family, familyTarget(family, c.req.path, search)] as const] : []),
    ]) {
      const verdict = rateLimit(c, dependencies, policy, { target });
      if (!verdict.ok) return errorResponse(c, verdict.error);
    }
    // Both preference cookies are read here only, never by a page's script, and travel over TLS only
    // wherever the site is served over it.
    const preference = { path: "/", sameSite: "Lax", httpOnly: true, secure: origin.startsWith("https://") } as const;
    const requested = c.req.query("lang");
    if (requested && config.site.locales.includes(requested) && isDocumentRequest)
      setCookie(c, "lang", requested, { ...preference, maxAge: 31_536_000 });
    if (config.site.demo && isDocumentRequest && hideDemoNotice) setCookie(c, "demo-notice", "hidden", preference);
    await next();
    if (row.noindex) c.header("x-robots-tag", NO_INDEX);
    if (c.res.headers.get("content-type")?.startsWith("text/html") || row.localized) {
      c.header("vary", "Cookie", { append: true });
      if (config.site.followBrowserLanguage !== false) c.header("vary", "Accept-Language", { append: true });
    }
  });

  app.use("/api/*", apiEntrance(dependencies, SITE_API), ...apiGuards(dependencies, SITE_API));
  for (const contactPath of CONTACT_PATHS)
    app.use(contactPath, bodyLimit({ maxSize: 1024, onError: (c) => errorResponse(c, "request-too-large") }));

  app.get("*", keptPages(dependencies, pages));

  const inSnapshot = async (c: Context<AppEnvironment>, next: Next) => {
    if (!dependencies.readPublicSnapshot) return next();
    await dependencies.readPublicSnapshot(async () => {
      await next();
      if (dependencies.provisionalCounts?.()) {
        c.header(COMPLETENESS_HEADERS.counts, "provisional");
        c.header("cache-control", "no-store");
      }
    }, c.req.raw.signal);
  };
  // Every read (HEAD is answered by the GET handler, so it reads and is labelled the same way) and the reveal, but
  // those of the live database and the files kept in memory (the ones of no family).
  app.get("*", (c, next) => {
    const { file, family }: PageRoute = routePolicy(c, pages) ?? {};
    return routePolicy<ApiTable>(c, SITE_API)?.live || (file && !family) ? next() : inSnapshot(c, next);
  });
  for (const contactPath of CONTACT_PATHS) app.post(contactPath, inSnapshot);
  // Inside the snapshot, whose slot length it reads.
  app.use(
    "*",
    cachePolicy(dependencies, (c) => siteCachePolicy(c, pages)),
  );

  app.route("/api", signingRoutes(dependencies));
  app.route("/api", groupRoutes(dependencies));
  app.route("/api", slugRoutes(dependencies));
  app.route("/api", publicRoutes(publicReads(dependencies)));
  const { sharedFiles } = dependencies.context;
  if (sharedFiles) app.route("/api", sharedListRoutes(dependencies, sharedFiles));
  // A module's pages come before the petition routes, so `/<name>` is not read as a slug.
  addRoutes(app, moduleRoutes);
  app.route("/", pageRoutes(dependencies));
  return app;
}
