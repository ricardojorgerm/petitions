// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The account's API: sign-in, the account itself, its author routes, and a module's routes below the paths it
 * names (`sessionPaths`). The only sub-app that reads the session cookie, and it reads the live database, never the
 * published snapshot. Its answers are JSON for a script, so it never sets a page's cookies.
 */
import { getCookie } from "hono/cookie";
import type { Hono } from "hono";
import { isSessionVerifierCurrent } from "@petitions/core";
import { inTurns } from "@petitions/core/turns";
import type { RouterRoute } from "hono/types";
import type { ServerDependencies } from "../dependencies.ts";
import { NO_INDEX, type AppEnvironment } from "../http.ts";
import { SESSION_COOKIE } from "../security/session.ts";
import { cachePolicy } from "../public-response.ts";
import { ACCOUNT_API } from "../security/route-policy.ts";
import { authRoutes } from "../routes/api/auth.ts";
import { accountRoutes } from "../routes/api/account.ts";
import { authorRoutes } from "../routes/api/author.ts";
import { addRoutes, apiEntrance, apiGuards, createSubApp, securityHeaders, translate } from "./shared.ts";

export function accountApp(
  dependencies: ServerDependencies,
  log: (line: string) => void,
  moduleRoutes: readonly RouterRoute[],
): Hono<AppEnvironment> {
  const app = createSubApp(log);
  const { storage, clock } = dependencies.context;
  const verifyTurn = inTurns(storage.transactionsAtOnce, storage.transactionsAtOnce);
  app.use("*", securityHeaders(dependencies.config.site.origin));
  app.use(
    "*",
    cachePolicy(dependencies, () => "noStore"),
  );
  app.use("*", translate(dependencies));
  app.use("*", async (c, next) => {
    await next();
    c.header("x-robots-tag", NO_INDEX);
  });
  app.use("*", apiEntrance(dependencies, ACCOUNT_API));
  app.use("*", async (c, next) => {
    const session = dependencies.sessions.decode(getCookie(c, SESSION_COOKIE), clock.now());
    const verified = session && (await verifyTurn(() => isSessionVerifierCurrent(storage, session), c.req.raw.signal));
    c.set("session", verified ? session : undefined);
    await next();
  });
  app.use("*", ...apiGuards(dependencies, ACCOUNT_API));

  app.route("/api/auth", authRoutes(dependencies));
  app.route("/api/account", accountRoutes(dependencies));
  app.route("/api/author", authorRoutes(dependencies));
  addRoutes(app, moduleRoutes);
  return app;
}
