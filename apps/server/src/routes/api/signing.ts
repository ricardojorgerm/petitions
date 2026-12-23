// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Anonymous signing endpoints. Submission, withdrawal and email-ticket routes are cookie-less: the session middleware
 * skips them, they never set cookies, and browsers call them with `credentials: "omit"`. Submission and withdrawal
 * answer through `uniformResponse()` only.
 */
import { Hono } from "hono";
import type { ServerDependencies } from "../../dependencies.ts";
import type { AppEnvironment } from "../../http.ts";
import { reportRoutes } from "./signing/reports.ts";
import { submissionRoutes } from "./signing/submissions.ts";
import { ticketRoutes } from "./signing/tickets.ts";

export function signingRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  app.route("/", ticketRoutes(dependencies));
  app.route("/", submissionRoutes(dependencies));
  app.route("/", reportRoutes(dependencies));
  return app;
}
