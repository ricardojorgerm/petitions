// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * HTML pages. Reading pages work without JavaScript; interactive pages
 * ship one page module plus a JSON data block with the strings they need.
 */
import { Hono } from "hono";
import { publicReads, type ServerDependencies } from "../dependencies.ts";
import type { AppEnvironment } from "../http.ts";
import { keptFile } from "../public-response.ts";
import { createPageKit } from "./pages/kit.ts";
import { createShareCards } from "./pages/share-card.ts";
import { registerInfoPages, registerSitePages } from "./pages/site-pages.ts";
import { registerAppPages } from "./pages/app-pages.ts";
import { registerAuthorPages } from "./pages/author-pages.ts";
import { registerPetitionActions, registerPetitionPage } from "./pages/petition-pages.ts";
import { registerSharePages } from "./pages/share-pages.ts";

export { clientMessages } from "../client-messages.ts";
export { loadPetition, buildPetitionViewModel } from "./pages/petition-model.ts";

export function pageRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  // Pages read through the public context when there is one, the author-facing pages included.
  const pageDependencies = publicReads(dependencies);
  const app = new Hono<AppEnvironment>();
  const kit = createPageKit(pageDependencies);
  dependencies.errorPage = kit.errorPage;

  // Other sites may show the card.
  app.use("/site-card.png", async (c, next) => {
    await next();
    c.header("cross-origin-resource-policy", "cross-origin");
  });
  // The site's own colours and name font travel as a tiny same-origin stylesheet: the CSP (style-src 'self') refuses
  // inline styles. They are the same for every page; a petition's theme only tints its support panel.
  // The operator's images and fonts are served beside it, under the site's own security headers.
  for (const [name, { content, type, version }] of Object.entries(kit.brandFiles))
    app.get(`/${name}`, keptFile(content, type, version));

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
