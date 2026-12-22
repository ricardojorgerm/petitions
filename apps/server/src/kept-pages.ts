// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Finished pages, kept in memory for a short while, so a crowd on one page has it drawn once in each language. A page
 * holds nothing of its reader: they differ by address, language and the demo notice only.
 */
import type { MiddlewareHandler } from "hono";
import type { ServerDependencies } from "./dependencies.ts";
import type { AppContext, AppEnvironment } from "./http.ts";
import { keptBody, setCachePolicy } from "./public-response.ts";
import { type PageRoute, routePolicy, type Table } from "./security/route-policy.ts";

const MOST_PAGES = 300;
/** Compressing better would hold the thread for longer than drawing the page. */
const QUALITY = 5;

type Kept = ((c: AppContext) => Response) | undefined;

export function keptPages(
  dependencies: ServerDependencies,
  pages: Table<PageRoute>,
): MiddlewareHandler<AppEnvironment> {
  const kept = new Map<string, { until: number; page: Promise<Kept> }>();
  return async (c, next) => {
    const { query, cache }: PageRoute = routePolicy(c, pages) ?? {};
    if (!dependencies.keepPagesSeconds || !query) return next();
    const asked = new URL(c.req.url);
    const address = new URL(asked.pathname, asked);
    for (const name of query)
      if (asked.searchParams.has(name)) address.searchParams.set(name, asked.searchParams.get(name)!);
    const key = [c.get("t").locale, c.get("demoNotice"), address.pathname + address.search].join(" ");

    const held = kept.get(key);
    const page = held && held.until > Date.now() ? await held.page : undefined;
    if (page) {
      if (cache || c.res.headers.has("set-cookie")) setCachePolicy(c, "noStore", dependencies);
      return page(c);
    }
    const drawing = (async (): Promise<Kept> => {
      // Links on the page repeat its address: without what it does not read, one visitor's never reaches another.
      c.req.raw = new Request(address, c.req.raw);
      await next();
      if (c.res.status !== 200 || dependencies.provisionalCounts?.()) return undefined;
      const html = Buffer.from(await c.res.arrayBuffer());
      c.res = new Response(html, c.res);
      return keptBody(html, c.res.headers.get("content-type")!, QUALITY);
    })();
    kept.delete(key);
    kept.set(key, { until: Date.now() + dependencies.keepPagesSeconds * 1000, page: drawing.catch(() => undefined) });
    if (kept.size > MOST_PAGES) kept.delete(kept.keys().next().value!);
    let drawn: Kept;
    try {
      drawn = await drawing;
    } finally {
      if (!drawn) kept.delete(key);
    }
  };
}
