// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The infrastructure: the probes a load balancer or orchestrator asks, and the static files. Neither reads the
 * session, a language or the public snapshot, and neither ever sets a cookie.
 */
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { fileURLToPath } from "node:url";
import { servedStylesheet, type ServerDependencies } from "../dependencies.ts";
import { keptFile } from "../public-response.ts";
import type { AppEnvironment } from "../http.ts";
import { createSubApp, securityHeaders } from "./shared.ts";

const STATIC_ROOT = fileURLToPath(new URL("../../static/", import.meta.url));

/**
 * Liveness says only that the process answers; readiness that it should get traffic. They are answered before
 * anything else, with the security headers as their only middleware: no log line.
 */
export function probes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const headers = securityHeaders(dependencies.config.site.origin);
  app.get("/healthz", headers, (c) => c.text("ok"));
  app.get("/readyz", headers, async (c) => {
    c.header("cache-control", "no-store");
    return (await (dependencies.ready?.() ?? true)) ? c.text("ready") : c.text("not ready", 503);
  });
  app.get("/readyz/intake", headers, async (c) => {
    c.header("cache-control", "no-store");
    const ready = (await (dependencies.ready?.() ?? true)) && (await (dependencies.intakeReady?.() ?? true));
    return ready ? c.text("ready") : c.text("not ready", 503);
  });
  return app;
}

/**
 * Only a name that carries its content's hash (a bundle, its licence notes, the theme script) and the proving
 * files are kept for a year: the area catalogs and the rest keep their address across builds.
 */
export function staticCacheControl(path: string): string {
  return /^\/static\/build\/[\w-]+-(?:[A-Z0-9]{8}|[\w-]{64})\.js(?:\.LEGAL\.txt)?$/.test(path) ||
    path.startsWith("/static/semaphore/")
    ? "public, max-age=31536000, immutable"
    : "public, max-age=3600";
}

/** Everything below `/static/`: the files, with the security headers and each file's cache policy. */
export function staticFiles(dependencies: ServerDependencies, log: (line: string) => void): Hono<AppEnvironment> {
  const app = createSubApp(log);
  app.use("*", securityHeaders(dependencies.config.site.origin));
  app.use("*", async (c, next) => {
    await next();
    if (c.req.path.startsWith("/static/build/editor-offline-")) c.header("service-worker-allowed", "/criar");
    if (c.req.path === "/static/build/manifest.json") {
      c.header("cache-control", "no-cache");
      return;
    }
    if (c.res.status === 200 && !c.res.headers.has("cache-control"))
      c.header("cache-control", staticCacheControl(c.req.path));
  });
  // The stylesheet without its comments and indentation (its integrity hash is of this form).
  app.get("/static/style.css", keptFile(servedStylesheet(), "text/css; charset=utf-8", dependencies.assets.style));
  app.use(
    "*",
    serveStatic({
      root: STATIC_ROOT,
      precompressed: true,
      rewriteRequestPath: (path) => path.replace(/^\/static/, ""),
    }),
  );
  return app;
}
