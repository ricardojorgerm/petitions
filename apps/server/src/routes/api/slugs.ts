// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Petition addresses: whether a slug is still free, which the create page asks before it publishes. It reads
 * the live database, so a petition published a moment ago already holds its address. No cookie is read or set.
 */
import { Hono } from "hono";
import { z } from "zod";
import { isPetitionSlug, SLUG_PATTERN } from "@petitions/core/slugs";
import type { ServerDependencies } from "../../dependencies.ts";
import { errorResponse, readJson, type AppEnvironment } from "../../http.ts";

export function slugRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;

  app.post("/slugs/check", async (c) => {
    const body = await readJson(c, z.object({ slug: z.string().regex(SLUG_PATTERN) }).strict());
    if (!body) return errorResponse(c, "slug-invalid");
    return c.json({ available: isPetitionSlug(body.slug) && !(await context.storage.slugExists(body.slug)) });
  });

  return app;
}
