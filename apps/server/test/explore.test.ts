// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDays,
  EXPLORE_DEFAULTS,
  ensureTicketEpochs,
  publishPetition,
  runExploreSnapshot,
  today,
  type ExploreParams,
  type LifecycleFacts,
} from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  preparePublish,
  publish,
  registerMember,
  sign,
  type Member,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("Explore: filters, orders and pages", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  let author: Member;
  const ids: Record<string, string> = {};

  const setFacts = async (slug: string, change: (facts: LifecycleFacts, day: string) => Partial<LifecycleFacts>) => {
    const row = (await harness.context.storage.getPetitionBySlug(slug))!;
    await harness.context.storage.updateLifecycle(row.id, { ...row, ...change(row, today(harness.context)) });
  };
  const explore = (params: Partial<ExploreParams>, pageSize = 20) =>
    harness.context.storage.explorePetitions({
      ...EXPLORE_DEFAULTS,
      ...params,
      today: today(harness.context),
      pageSize,
    });
  const slugs = async (params: Partial<ExploreParams>, pageSize?: number) =>
    (await explore(params, pageSize)).rows.map((row) => row.slug);

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    const alice = await registerMember(harness);
    await registerMember(harness);
    await openLog(harness); // logged, so the members count toward the floor
    const titles: Record<string, string> = {
      arvores: "Árvores no bairro",
      bicicletas: "Bicicletas na avenida",
      casas: "Casas para quem cá vive",
      dunas: "Dunas protegidas",
      escolas: "Escolas abertas ao fim de semana",
      fontes: "Fontes de água potável",
    };
    for (const [slug, title] of Object.entries(titles)) {
      const published = await publish(harness, author, { slug, title, closesInDays: 60 });
      ids[slug] = published.petitionId;
      if (slug === "bicicletas")
        expect((await sign(harness, alice, published, { fullName: "Alice Lopes" })).ok).toBe(true);
      harness.clock.advanceDays(1);
    }
    await harness.closeSlot();
    // casas: closed. dunas: in adhesion, signable for 3 more days. escolas: open but past its closing day
    // (the scheduler has not run yet), so not signable. fontes: a draft, never public.
    await setFacts("casas", (_, day) => ({ state: "closed", closedOn: day }));
    await setFacts("dunas", (_, day) => ({
      state: "adhesion",
      deliveredOn: day,
      admittedOn: day,
      adhesionEndsOn: addDays(day, 3),
    }));
    await setFacts("escolas", (_, day) => ({ closesOn: addDays(day, -1) }));
    await setFacts("fontes", () => ({ state: "draft", publishedOn: null }));
    await runExploreSnapshot(harness.context);

    const dependencies = await buildDependencies({
      config: { ...harness.context.config, site: { ...harness.context.config.site, sitemap: true } },
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    app = createApp(dependencies);
  });
  afterAll(() => harness.close());

  it("separates open (signable today) from finished, and never lists drafts", async () => {
    expect((await slugs({ status: "open", order: "title" })).sort()).toEqual(["arvores", "bicicletas", "dunas"]);
    expect((await slugs({ status: "finished", order: "title" })).sort()).toEqual(["casas", "escolas"]);
    expect(await slugs({ status: "all", order: "title" })).toEqual([
      "arvores",
      "bicicletas",
      "casas",
      "dunas",
      "escolas",
    ]);
  });

  it("lists the home page and the public petitions in the sitemap, without drafts or hidden ones", async () => {
    const { sql } = harness.database;
    const listed = async () => {
      const xml = await (await app.request("/sitemap.xml")).text();
      return [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, url]) => new URL(url!).pathname);
    };
    expect(await listed()).toEqual(["/", "/escolas", "/dunas", "/casas", "/bicicletas", "/arvores"]);
    await sql`update petitions set moderation_hidden = true where slug = 'casas'`;
    expect(await listed()).not.toContain("/casas");
    await sql`update petitions set moderation_hidden = false where slug = 'casas'`;
  });

  it("orders by newest, signatures received, closing date and title", async () => {
    expect(await slugs({ status: "all", order: "newest" })).toEqual([
      "escolas",
      "dunas",
      "casas",
      "bicicletas",
      "arvores",
    ]);
    expect((await slugs({ status: "open", order: "received" }))[0]).toBe("bicicletas");
    // Signing ends on the adhesion date during adhesion, not the original closing day.
    expect(await slugs({ status: "open", order: "closing" })).toEqual(["dunas", "arvores", "bicicletas"]);
    expect(await slugs({ status: "all", order: "title" })).toEqual([
      "arvores",
      "bicicletas",
      "casas",
      "dunas",
      "escolas",
    ]);
  });

  it("searches the text within the chosen filter", async () => {
    expect(await slugs({ text: "bicicletas", status: "all" })).toEqual(["bicicletas"]);
    expect(await slugs({ text: "casas", status: "open" })).toEqual([]);
    expect(await slugs({ text: "casas", status: "finished" })).toEqual(["casas"]);
  });

  it("orders the whole result set before paging", async () => {
    const all = await slugs({ status: "all", order: "title" });
    const pages = [1, 2, 3].map((page) => slugs({ status: "all", order: "title", page }, 2));
    expect((await Promise.all(pages)).flat()).toEqual(all);
    const beyond = await explore({ status: "all", page: 9 }, 2);
    expect(beyond).toMatchObject({ total: 5, rows: [] });
    // The largest page number the address takes answers the same way.
    const page = await app.request("/?estado=todas&pagina=999999");
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("Árvores no bairro");
  });

  it("renders the form, the results and the pages without JavaScript", async () => {
    const page = await (await app.request("/?estado=todas&ordem=a-z")).text();
    // The header marks the current section.
    expect(page).toMatch(/<a href="\/"\s+aria-current="page">Explorar petições<\/a>/);
    // Sorting and filtering are links; the current choices are marked, and the search keeps them.
    expect(page).toMatch(/href="\/\?estado=todas&amp;ordem=a-z"\s+aria-current="page"\s*>A–Z</);
    expect(page).toMatch(/href="\/\?estado=todas&amp;ordem=a-z"\s+aria-current="page"\s*>Todas</);
    expect(page).toContain('<input type="hidden" name="estado" value="todas" />');
    expect(page.indexOf("Árvores no bairro")).toBeLessThan(page.indexOf("Bicicletas na avenida"));
    expect(page).toContain("Fechada");
    expect(page).not.toContain("Fontes de água potável");
    expect(page).not.toContain('class="pager"');
    // During adhesion the line shows the adhesion end.
    const dunas = (await harness.context.storage.getPetitionBySlug("dunas"))!;
    const open = await (await app.request("/")).text();
    const daysToEnd = Math.round((Date.parse(dunas.adhesionEndsOn!) - Date.parse(today(harness.context))) / 86_400_000);
    // Within a week an entry says how many days are left, the same way the petition page does.
    expect(open).toContain(
      daysToEnd > 1 ? `Fecha dentro de ${daysToEnd} dias` : daysToEnd === 1 ? "Fecha dentro de 1 dia" : "Fecha hoje",
    );
    // Further off, it gives the closing day.
    expect(open).toMatch(/Fecha a \d{1,2} [a-z]+ \d{4}/);
  });

  it("falls back to defaults for invalid parameters and offers to clear filters when nothing matches", async () => {
    const response = await app.request("/?estado=nada&ordem=x&pagina=-4");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Petições abertas");
    const empty = await (await app.request("/?q=inexistente&estado=terminadas")).text();
    expect(empty).toContain("Não encontrámos petições para «inexistente» com estes filtros.");
    expect(empty).toContain('<a class="button secondary" href="/">Limpar a pesquisa e os filtros</a>');
    // The empty list still offers the way to start one.
    expect(empty).toContain('href="/criar"');
  });

  it("keeps the home page up against an invisible null character, in a petition or in the search", async () => {
    const prepared = await preparePublish(harness, author, { contact: "autora\u0000@example.org" });
    expect(await publishPetition(harness.context, prepared.request)).toMatchObject({ ok: false });
    for (const path of ["/", "/?q=%00", "/?q=casa%00rua"]) {
      const response = await app.request(path);
      expect([path, response.status]).toEqual([path, 200]);
      expect(await response.text()).toContain("Petições abertas");
    }
  });

  it("shows a petition's own text for a text language it does not have", async () => {
    await publish(harness, author, {
      slug: "so-espanhol",
      title: "Bancos no jardim",
      translations: {
        es: {
          title: "Bancos en el jardín",
          summary: "Pedimos bancos.",
          sections: [{ id: "pedido", title: "La petición", body: "Texto de la petición." }],
        },
      },
    });
    await harness.closeSlot();
    for (const path of ["/so-espanhol?text=constructor", "/so-espanhol/assinar?text=constructor"]) {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Bancos no jardim");
    }
  });
});

describe("Explore: the site's language", () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createHarness();
  });
  afterAll(() => harness.close());

  it("lists a petition in the site's language when the author translated it, otherwise in its own", async () => {
    const author = await registerMember(harness);
    await ensureTicketEpochs(harness.context);
    await publish(harness, author, {
      slug: "traduzida",
      title: "Mais árvores na avenida",
      summary: "Pedimos à Câmara que plante árvores.",
      translations: {
        en: {
          title: "More trees on the avenue",
          summary: "We ask the council to plant trees.",
          sections: [{ id: "pedido", title: "The request", body: "Request text." }],
        },
      },
    });
    await harness.closeSlot();
    const listed = async (locale?: string) =>
      (
        await harness.context.storage.explorePetitions({
          ...EXPLORE_DEFAULTS,
          status: "all",
          today: today(harness.context),
          pageSize: 20,
          ...(locale ? { locale } : {}),
        })
      ).rows.find((row) => row.slug === "traduzida")!;

    expect(await listed("en")).toMatchObject({
      title: "More trees on the avenue",
      summary: "We ask the council to plant trees.",
      locale: "en",
    });
    // No translation into the site's language (or no language given): the reference text, marked as such.
    for (const locale of ["pt-PT", "mwl", undefined])
      expect(await listed(locale)).toMatchObject({
        title: "Mais árvores na avenida",
        summary: "Pedimos à Câmara que plante árvores.",
        locale: "pt-PT",
      });
  });
});
