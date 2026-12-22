// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A petition's sharing page, link-preview images and QR codes. */
import type { Hono } from "hono";
import { qrPng, qrSvg, socialCard } from "../../views/social-image.ts";
import { fitTitle } from "@petitions/rendering";
import { shareView } from "../../views/share.ts";
import { documentText, type Translator } from "@petitions/core";
import type { AppEnvironment } from "../../http.ts";
import { alreadyHeld } from "../../public-response.ts";
import type { PageKit } from "./kit.ts";
import type { ShareCards } from "./share-card.ts";

export function registerSharePages(app: Hono<AppEnvironment>, kit: PageKit, cards: ShareCards): void {
  const { config, render, sharedPageScriptData, resolvePublicPetitionPage } = kit;
  const { cardInput, socialDescription, cardUrl } = cards;
  app.get("/:slug/partilhar", async (c) => {
    const page = await resolvePublicPetitionPage(c);
    if (page instanceof Response) return page;
    const { loaded } = page;
    const text = documentText(loaded.document, c.get("t").locale);
    const card = await cardInput(loaded, c.get("t").locale);
    return render(
      c,
      c.get("t").t("share.title"),
      shareView(c.get("t"), text.title, `${config.site.origin}/${loaded.petition.slug}`, loaded.petition.slug),
      {
        script: "share",
        // The page and its link preview share the same card content.
        data: { ...sharedPageScriptData(c), card },
        // This page is shared too: the same preview card and tags as the petition page.
        social: {
          url: `${config.site.origin}/${loaded.petition.slug}`,
          image: cardUrl(loaded, c.get("t").locale, card),
          imageAlt: c.get("t").t("card.alt", { title: fitTitle(text.title, 80), count: card.text.count ?? "" }),
          title: text.title,
          description: await socialDescription(loaded, c.get("t").locale, text.summary, card),
        },
        ownReport: true,
      },
    );
  });

  // The link-preview images: the wide card (first) and a square one for places that crop to a square.
  for (const [path, shape] of [
    ["preview.png", "wide"],
    ["preview-square.png", "square"],
  ] as const)
    app.get(`/:slug/partilhar/${path}`, async (c) => {
      const page = await resolvePublicPetitionPage(c);
      if (page instanceof Response) return page;
      // The language is the one asked for in the address, else the petition's own: never the requester's cookie.
      const requestedLocale = c.req.query("lang") ?? "";
      const locale = config.site.locales.includes(requestedLocale) ? requestedLocale : page.loaded.document.locale;
      const card = socialCard(await cardInput(page.loaded, locale), shape, kit.dependencies.brand);
      // Visibility is checked on every request that reaches the server. Caches may keep the image for an hour, but
      // the address changes with what the card draws (`v=`), so a cached copy is never a stale card.
      c.header("cache-control", "public, max-age=3600");
      // Other sites may show the preview (chat apps fetch it; some embed it directly).
      c.header("cross-origin-resource-policy", "cross-origin");
      // The validator is known before drawing: the image a requester already has is not drawn again.
      if (alreadyHeld(c, card.validator)) return c.body(null, 304);
      c.header("content-type", "image/png");
      return c.body(new Uint8Array(await card.png()).buffer);
    });

  const qrCaption = (t: Translator, slug: string) => {
    const address = `${new URL(config.site.origin).host}/${slug}`;
    return {
      action: t.t("share.flyerScan"),
      address,
      label: t.t("share.qrLabel", { address }),
      // The same words as the flyer, in the same voice as the line above it.
      note: t.t("share.flyerFree"),
    };
  };
  const qrPngRoute = (path: string, captioned: boolean, suffix: string) =>
    app.get(`/:slug/partilhar/${path}`, async (c) => {
      const page = await resolvePublicPetitionPage(c);
      if (page instanceof Response) return page;
      const { slug } = page.loaded.petition;
      const svg = qrSvg(`${config.site.origin}/${slug}`, captioned ? qrCaption(c.get("t"), slug) : undefined);
      c.header("content-type", "image/png");
      c.header("content-disposition", `attachment; filename="${slug}-${suffix}.png"`);
      c.header("cache-control", "public, max-age=86400");
      return c.body(new Uint8Array(await qrPng(svg)).buffer);
    });
  // The download: the code with what to do and the short address under it, ready to print as it is.
  qrPngRoute("qr.png", true, "qr");
  // The code alone, square, for placing in other designs.
  qrPngRoute("qr-quadrado.png", false, "qr-quadrado");
  // The captioned code as a vector, for print at any size; shown in the browser, saved from there.
  app.get("/:slug/partilhar/qr.svg", async (c) => {
    const page = await resolvePublicPetitionPage(c);
    if (page instanceof Response) return page;
    const { slug } = page.loaded.petition;
    c.header("content-type", "image/svg+xml");
    c.header("content-disposition", `inline; filename="${slug}-qr.svg"`);
    c.header("cache-control", "public, max-age=86400");
    return c.body(qrSvg(`${config.site.origin}/${slug}`, qrCaption(c.get("t"), slug)));
  });
}
