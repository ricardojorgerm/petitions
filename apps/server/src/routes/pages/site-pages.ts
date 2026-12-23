// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The home page, the web app manifest, and the help, terms and reporting pages. */
import type { ReportData } from "@petitions/rendering";
import type { Hono } from "hono";
import { readFileSync } from "node:fs";
import { BRAND } from "@petitions/core/brand";
import {
  currentLimits,
  EXPLORE_PAGE_SIZE,
  parseExploreParams,
  documentText,
  publicStatus,
  readTransparency,
  today,
  isPetitionSlug,
  slugFromReference,
} from "@petitions/core";
import { actualNow, type AppEnvironment } from "../../http.ts";
import { homeView } from "../../views/home.ts";
import { documentView, helpView, logsView, reportView, termsView } from "../../views/info.ts";
import { developersView } from "../../views/developers.ts";
import { clientMessages } from "../../client-messages.ts";
import { loadPetition, publicClockDelayed } from "./petition-model.ts";
import type { PageKit } from "./kit.ts";

/** How long the home page's site-wide figures are reused. */
const STATS_MILLISECONDS = 30_000;
/** The most addresses a sitemap may list (sitemaps.org). */
const SITEMAP_ADDRESSES = 50_000;

export function registerSitePages(app: Hono<AppEnvironment>, kit: PageKit): void {
  const { dependencies, context, config, render } = kit;
  // The web app manifest in the page's language. "display: browser" on purpose: the address bar stays
  // visible, so people can always check which site they are signing on.
  app.get("/site.webmanifest", (c) => {
    const asked = c.req.query("lang") ?? "";
    const locale = config.site.locales.includes(asked) ? asked : config.site.defaultLocale;
    const t = dependencies.translator(locale);
    c.header("content-type", "application/manifest+json");
    c.header("cache-control", "public, max-age=86400");
    return c.body(
      JSON.stringify({
        name: t.t("site.name"),
        short_name: t.t("site.name"),
        description: t.t("meta.description"),
        lang: locale,
        dir: "ltr",
        start_url: `/?lang=${locale}`,
        display: "browser",
        theme_color: (dependencies.brand.colours?.drawn ?? BRAND).light.accent,
        background_color: "#ffffff",
        icons: [
          { src: "/static/favicon.svg", type: "image/svg+xml", sizes: "any" },
          { src: "/static/icon-192.png", type: "image/png", sizes: "192x192" },
          { src: "/static/icon-512.png", type: "image/png", sizes: "512x512" },
          { src: "/static/icon-maskable-512.png", type: "image/png", sizes: "512x512", purpose: "maskable" },
        ],
      }),
    );
  });

  const { robots } = config.site;
  if (robots)
    app.get("/robots.txt", (c) => {
      c.header("cache-control", "public, max-age=3600");
      return c.text(robots);
    });

  if (config.site.sitemap)
    app.get("/sitemap.xml", async (c) => {
      const slugs = await context.storage.listPublicSlugs(SITEMAP_ADDRESSES - 1);
      const urls = ["", ...slugs].map((path) => `<url><loc>${config.site.origin}/${path}</loc></url>`);
      return c.body(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`,
        200,
        { "content-type": "application/xml; charset=utf-8" },
      );
    });

  // The figures are the same for everyone and change once a slot, so they are read once per STATS_MILLISECONDS, on
  // the real clock and only once read: a read in flight belongs to its own request's snapshot.
  let stats: { day: string; until: number; value: Awaited<ReturnType<typeof context.storage.publicStats>> } | undefined;
  const siteStats = async (day: string) => {
    const now = actualNow(dependencies).getTime();
    if (stats?.day === day && now < stats.until) return stats.value;
    const value = await context.storage.publicStats(day);
    stats = { day, until: now + STATS_MILLISECONDS, value };
    return value;
  };

  app.get("/", async (c) => {
    const params = parseExploreParams(c.req.query());
    const { slotMinutes } = context.settings();
    const query = { ...params, today: today(context), pageSize: EXPLORE_PAGE_SIZE, locale: c.get("t").locale };
    const [{ total, rows, snapshotDay }, stats, limits] = await Promise.all([
      context.storage.explorePetitions(query),
      siteStats(query.today),
      currentLimits(context),
    ]);
    const results = {
      params,
      total,
      pageSize: EXPLORE_PAGE_SIZE,
      rows,
      stats,
      today: query.today,
      snapshotDay,
      delayed: publicClockDelayed(dependencies),
      slotMinutes,
      asOf: context.clock.now().toISOString(),
    };
    return render(
      c,
      params.text || c.get("t").t("explore.title"),
      homeView(c.get("t"), results, config.site.exploreLayout, kit.iconTexts(c.get("t").locale)),
      {
        description: c.get("t").t("meta.description"),
        explorePage: true,
        tour: { guest: limits.values.guestSignatures, firstVisit: true },
      },
    );
  });
}

export function registerInfoPages(app: Hono<AppEnvironment>, kit: PageKit): void {
  const { dependencies, context, config, region, render, sharedPageScriptData, notFound } = kit;
  app.get("/ajuda", (c) =>
    render(
      c,
      c.get("t").t("help.title"),
      helpView(c.get("t"), c.req.query("sec") ?? "geral", region, dependencies.text[c.get("t").locale]?.help),
      {
        script: "help",
      },
    ),
  );
  const guide = readFileSync(region.guideFile, "utf8");
  app.get(region.guidePath, (c) => render(c, c.get("t").t("help.law"), documentView(guide)));
  app.get("/ajuda/compromisso", (c) => {
    const version = c.req.query("versao") ?? config.undertakingVersion;
    const text = Object.hasOwn(region.undertakings, version) ? region.undertakings[version] : undefined;
    return text ? render(c, c.get("t").t("help.undertaking"), documentView(text)) : notFound(c);
  });
  app.get("/termos", (c) =>
    render(
      c,
      c.get("t").t("terms.title"),
      termsView(c.get("t"), {
        operator: config.site.operator,
        archiveDays: config.retention.autoArchiveAfterCloseDays,
        purgeDays: config.retention.purgeAfterArchiveDays,
        sessionHours: config.windows.sessionHours,
        reportDays: config.retention.reportDaysAfterClose,
        automatedChecks: Boolean(dependencies.moderationChecks),
        sourceUrl: config.site.sourceUrl,
        clauses: dependencies.text[c.get("t").locale]?.clauses,
      }),
    ),
  );
  app.get("/privacidade", (c) => c.redirect("/termos", 301));
  app.get("/programadores", async (c) =>
    render(
      c,
      c.get("t").t("footer.developers"),
      developersView(c.get("t"), config, (await currentLimits(dependencies.context)).values),
    ),
  );
  app.get("/registos", async (c) => {
    // A first entry that names a retired log says the log restarted from an archive (--rescue restart).
    const [first] = await context.storage.listTransparency(0, 1);
    const body = first && readTransparency(first);
    const restart =
      body?.kind === "recovered" && typeof body.data.retiredGeneration === "number"
        ? { day: body.day, generation: body.data.retiredGeneration }
        : undefined;
    return render(c, c.get("t").t("logs.title"), logsView(c.get("t"), restart));
  });
  app.get("/denunciar", async (c) => {
    // From a petition's page, the form starts with that petition (and names it).
    const reference = (c.req.query("p") ?? "").slice(0, 200);
    const slug = slugFromReference(reference);
    const found = isPetitionSlug(slug) ? await context.storage.getPetitionBySlug(slug) : undefined;
    const status = publicStatus(found);
    const petition = found && status !== "unpublished" && status !== "removed" ? found : undefined;
    // A hidden petition's text is not served: its address is enough to report it.
    const document =
      petition && status !== "hidden" ? (await loadPetition(dependencies, petition))?.document : undefined;
    const title = document && documentText(document, c.get("t").locale).title;
    return render(
      c,
      c.get("t").t("report.title"),
      reportView(c.get("t"), petition ? `${config.site.origin}/${petition.slug}` : reference, title),
      {
        script: "report",
        aside: true,
        data: {
          ...sharedPageScriptData(c),
          messages: clientMessages(dependencies, c.get("t").locale, "report"),
          reportsPerDay: config.rateLimits.reportsPerAccountPerDay,
        } satisfies ReportData,
        ownReport: petition !== undefined,
      },
    );
  });
}
