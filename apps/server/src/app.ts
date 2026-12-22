// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The Hono application: the probes, the static files, the account's API and the public site, each a sub-app that
 * carries only its own middleware. Which one answers is decided once, from the path. A sub-app is fetched rather
 * than merged with `route()`, which would run its middleware for every other sub-app's requests too.
 */
import { Hono } from "hono";
import type { ServerDependencies } from "./dependencies.ts";
import type { AppEnvironment } from "./http.ts";
import { readsSession } from "./security/route-policy.ts";
import { probes, staticFiles } from "./sub-apps/infrastructure.ts";
import { accountApp } from "./sub-apps/account.ts";
import { publicApp } from "./sub-apps/public.ts";

interface AppOptions {
  /**
   * A module's routes. Those below `sessionPaths` are mounted in the account's API, and the rest in the public
   * site, before the petition routes so `/<name>` is not read as a slug (the local demo guide).
   */
  registerExtraRoutes?: (app: Hono<AppEnvironment>) => void;
  /** API routes of those extras that read the account session, beside the core's own (`readsSession`). */
  sessionPaths?: readonly string[];
}

/** The sub-apps, each a whole app, and which one answers a path. */
export function createSubApps(
  dependencies: ServerDependencies,
  log: (line: string) => void = () => {},
  options: AppOptions = {},
) {
  const isAccountPath = (path: string) => readsSession(path, options.sessionPaths);
  // A module registers its routes once, here; each goes to the sub-app its path belongs to, in the order given.
  const extras = new Hono<AppEnvironment>();
  options.registerExtraRoutes?.(extras);
  const subApps = {
    probes: probes(dependencies),
    files: staticFiles(dependencies, log),
    account: accountApp(
      dependencies,
      log,
      extras.routes.filter((route) => isAccountPath(route.path)),
    ),
    site: publicApp(
      dependencies,
      log,
      extras.routes.filter((route) => !isAccountPath(route.path)),
    ),
  };
  /** The sub-app a request other than a probe goes to. */
  const subAppFor = (path: string) =>
    path.startsWith("/static/") ? subApps.files : isAccountPath(path) ? subApps.account : subApps.site;
  return { ...subApps, subAppFor };
}

export function createApp(
  dependencies: ServerDependencies,
  log: (line: string) => void = () => {},
  options: AppOptions = {},
): Hono<AppEnvironment> {
  const { probes, subAppFor } = createSubApps(dependencies, log, options);
  const app = new Hono<AppEnvironment>();
  // The probes' only middleware is on their own routes, so they can be merged in: nothing else runs for them.
  app.route("/", probes);
  app.all("*", (c) => subAppFor(c.req.path).fetch(c.req.raw, c.env));
  return app;
}
