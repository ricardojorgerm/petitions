// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * HTML pages. Reading pages work without JavaScript; interactive pages
 * ship one page module plus a JSON data block with the strings they need.
 */
import { Hono } from "hono";
import { publicReads, type ServerDependencies } from "../dependencies.ts";
import type { AppEnvironment } from "../http.ts";
import { createPageKit } from "./pages/kit.ts";
import { createShareCards } from "./pages/share-card.ts";
import { registerInfoPages, registerSitePages } from "./pages/site-pages.ts";
import { registerAppPages } from "./pages/app-pages.ts";
import { registerAuthorPages } from "./pages/author-pages.ts";
import { registerPetitionActions, registerPetitionPage } from "./pages/petition-pages.ts";
import { registerSharePages } from "./pages/share-pages.ts";

export { clientMessages } from "./pages/messages.ts";
export { loadPetition, buildPetitionViewModel } from "./pages/petition-model.ts";

export function pageRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  // Pages read through the public context when there is one, the author-facing pages included.
  const pageDependencies = publicReads(dependencies);
  const app = new Hono<AppEnvironment>();
  const kit = createPageKit(pageDependencies);

  // The site's own colours and name font travel as a tiny same-origin stylesheet: the CSP (style-src 'self') refuses
  // inline styles. They are the same for every page; a petition's theme only tints its support panel.
  const { brandCss, brandFiles } = kit;
  if (brandCss)
    app.get("/brand.css", (c) => {
      c.header("content-type", "text/css; charset=utf-8");
      c.header("cache-control", "public, max-age=3600");
      return c.body(brandCss);
    });
  // The operator's images and fonts, served under the site's own security headers.
  for (const [name, { content, type }] of Object.entries(brandFiles))
    app.get(`/${name}`, (c) => {
      c.header("content-type", type);
      c.header("cache-control", "public, max-age=3600");
      return c.body(new Uint8Array(content).buffer);
    });

  // Registration order matters: the canonical petition routes (/:slug) follow the reserved site routes.
  registerSitePages(app, kit);
  registerAppPages(app, kit);
  registerAuthorPages(app, kit);
  registerInfoPages(app, kit);
  const cards = createShareCards(kit);
  registerPetitionPage(app, kit, cards);
  registerSharePages(app, kit, cards);
  registerPetitionActions(app, kit);
  return app;
}
