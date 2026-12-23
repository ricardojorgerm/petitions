// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { RESERVED_SLUGS, slugFromReference } from "@petitions/core";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp, createSubApps } from "../src/app.ts";
import { PUBLIC_ENDPOINTS } from "../src/views/developers.ts";

describe("footer, developers page, terms and the official-site help entry", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  let anonymous: ReturnType<typeof createApp>;
  let subApps: ReturnType<typeof createSubApps>;

  const dependenciesFor = (operator?: { name: string; contact: string }) =>
    buildDependencies({
      config: {
        ...harness.context.config,
        site: { ...harness.context.config.site, ...(operator ? { operator } : {}) },
      },
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
  const build = async (operator?: { name: string; contact: string }) => createApp(await dependenciesFor(operator));
  /** Every route of every sub-app of the app. */
  const allRoutes = () =>
    [subApps.probes, subApps.files, subApps.account, subApps.site].flatMap((subApp) => subApp.routes);

  beforeAll(async () => {
    harness = await createHarness();
    const operator = { name: "Associação Exemplo", contact: "privacidade@exemplo.test" };
    app = await build(operator);
    subApps = createSubApps(await dependenciesFor(operator));
    anonymous = await build();
  });
  afterAll(() => harness.close());

  const page = async (path: string, target = app) => (await target.request(path)).text();

  it("serves editor and profile patterns that work in browsers' Unicode set mode", async () => {
    for (const path of ["/criar", "/conta"]) {
      const patterns = [...(await page(path)).matchAll(/pattern="([^"]+)"/g)].map((match) => match[1]!);
      expect(patterns.length).toBeGreaterThan(0);
      for (const pattern of patterns) {
        const validator = new RegExp("^(?:" + pattern + ")$", "v");
        expect(validator.test("uma-peticao")).toBe(true);
        expect(validator.test("bad!handle")).toBe(false);
      }
    }
  });

  it("checks only a candidate address without reading a session, reserving it or caching the result", async () => {
    const request = (body: unknown) =>
      app.request("/api/slugs/check", {
        method: "POST",
        headers: {
          origin: harness.context.config.site.origin,
          "content-type": "application/json",
          cookie: "session=invalid",
        },
        body: JSON.stringify(body),
      });
    const response = await request({ slug: "a-new-address" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ available: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await harness.context.storage.slugExists("a-new-address")).toBe(false);
    expect((await request({ slug: "a-new-address", document: { title: "private draft" } })).status).toBe(400);
    expect((await request({ slug: "bad address" })).status).toBe(400);
  });

  it("keeps every root path the site serves out of petition addresses", async () => {
    const served = new Set(
      allRoutes()
        .map((route) => route.path.split("/")[1] ?? "")
        .filter((segment) => segment && !segment.startsWith(":") && segment !== "*" && !segment.includes(".")),
    );
    // "p" and "u" are shorter than any address can be.
    expect([...served].filter((segment) => segment.length > 2 && !RESERVED_SLUGS.has(segment))).toEqual([]);
    const check = await app.request("/api/slugs/check", {
      method: "POST",
      headers: { origin: harness.context.config.site.origin, "content-type": "application/json" },
      body: JSON.stringify({ slug: "ajuda" }),
    });
    expect(await check.json()).toEqual({ available: false });
    expect(await page("/ajuda")).toContain("Como funciona");
  });

  it("uses canonical petition paths and accepts pasted links or bare references", async () => {
    expect((await app.request("/uma-peticao")).status).toBe(404);
    expect((await app.request("/p/uma-peticao/assinar?text=en")).status).toBe(404);
    for (const reference of ["https://exemplo.test/uma-peticao?x=1", "/uma-peticao", "uma-peticao"])
      expect(slugFromReference(reference)).toBe("uma-peticao");
  });

  it("routes the privacy shortcut to the terms", async () => {
    const response = await app.request("/privacidade");
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/termos");
  });

  it("names who runs the site from configuration, and says so when nobody is named", async () => {
    const named = await page("/termos");
    expect(named).toContain("Este site é gerido por Associação Exemplo.");
    expect(named).toContain('<a href="mailto:privacidade@exemplo.test">privacidade@exemplo.test</a>');
    expect(await page("/termos", anonymous)).toContain("Quem gere este site ainda não publicou nome nem contacto.");
    // A web address with an @ in its path is still a web address.
    const linked = await page(
      "/termos",
      await build({ name: "Associação Exemplo", contact: "https://exemplo.test/@contacto" }),
    );
    expect(linked).toContain('<a href="https://exemplo.test/@contacto"');
    expect(linked).not.toContain("mailto:");
  });

  it("states what is kept with the configured periods", async () => {
    const { retention, windows } = harness.context.config;
    for (const lang of ["pt-PT", "en"]) {
      const html = await page(`/termos?lang=${lang}`);
      expect(html).toContain(String(retention.autoArchiveAfterCloseDays));
      expect(html).toContain(String(retention.purgeAfterArchiveDays));
      expect(html).toContain(String(windows.sessionHours));
    }
  });

  it("names one terms clause per moderation category, which the fixed explanations point to", async () => {
    const terms = await page("/termos");
    for (const category of ["hate", "spam", "personal-data", "illegal", "under-review", "other"])
      expect(terms).toContain(`id="motivo-${category}"`);
    expect(terms).toContain('<h2 id="publicar">O que o site aceita publicar</h2>');
    expect(terms).toContain("sem meios automáticos");
    // Anyone who disagrees is told they can run their own site, and where else petitions can be made.
    expect(terms).toContain('id="o-seu-site"');
    expect(terms).toContain("pode criar o seu próprio site de petições");
    expect(terms).toContain('href="/ajuda#oficial"');
  });

  it("answers 'is this the official petitions site?' with the region pack's links", async () => {
    const help = await page("/ajuda");
    expect(help).toContain('id="oficial"');
    expect(help).toContain("É este o site oficial de petições? Existem alternativas?");
    for (const link of portugal.officialPetitionLinks) expect(help).toContain(`href="${link.url}"`);
    expect(await page("/termos")).toContain('<a href="/ajuda#oficial">');
  });

  it("answers people looking for a sign-up on the account page, and offers none", async () => {
    for (const lang of ["pt-PT", "en"]) {
      const html = await page(`/conta?lang=${lang}`);
      expect(html).toContain(lang === "en" ? "Creating an account?" : "Criar conta?");
      expect(html).toContain('<a class="button secondary" href="/">');
      expect(html).toContain('href="/criar"');
      expect(html).not.toContain('id="create-account"');
      // Neither the page nor the texts sent with it show that there is an administration section.
      expect(html.replace(/<script[^>]*application\/json[^]*?<\/script>/g, "")).not.toMatch(/administra/i);
      expect(html).not.toContain('"admin.');
    }
    expect((await app.request("/entrar")).headers.get("location")).toBe("/conta");
  });

  it("starts technical pages with the plain explanation", async () => {
    expect(await page("/programadores")).toContain('<a href="/ajuda#simply">');
    // The days an API reader sees are in the site's zone, the region's until the administrator changes it.
    expect(await page("/programadores")).toContain("datas do calendário no fuso horário Europe/Lisbon");
    expect(await page("/programadores?lang=en")).toContain("calendar dates in the Europe/Lisbon time zone");
    expect(await page("/registos")).toContain('<a href="/ajuda#simply">');
  });

  it("lists exactly the public endpoints in the route table, and no account, author or administration route", async () => {
    // The public site holds the public API and nothing else of it: the account's routes are another sub-app.
    const routes = new Set(
      subApps.site.routes
        .filter((route) => (route.method === "GET" || route.method === "POST") && route.path.startsWith("/api/"))
        .map((route) => `${route.method} ${route.path}`),
    );
    const listed = PUBLIC_ENDPOINTS.filter((endpoint) => endpoint.path.startsWith("/api/")).map(
      (endpoint) => `${endpoint.method} ${endpoint.path}`,
    );
    expect(new Set(listed)).toEqual(routes);
    for (const endpoint of PUBLIC_ENDPOINTS.filter((endpoint) => !endpoint.path.startsWith("/api/")))
      expect(
        subApps.site.routes.some((route) => route.method === endpoint.method && route.path === endpoint.path),
      ).toBe(true);
    for (const route of subApps.account.routes.filter((route) => route.method !== "ALL"))
      expect(route.path, route.path).toMatch(/^\/api\/(account|auth|author)(\/|$)/);
    const developers = await page("/programadores");
    for (const endpoint of PUBLIC_ENDPOINTS) expect(developers).toContain(`${endpoint.method} ${endpoint.path}`);
    expect(developers).not.toMatch(/\/api\/(account|auth|author)/);
  });
});
