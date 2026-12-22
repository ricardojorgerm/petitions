// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, ensureTicketEpochs, NO_MODERATION, runGroupBatch } from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  type Member,
  type PublishedPetition,
  sessionCookie,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const ORIGIN = "https://peticoes.test";

describe("the session cookie belongs to the API: no page navigation identifies an account", () => {
  let harness: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  let author: Member;
  let other: Member;
  let petition: PublishedPetition;

  const cookie = (member: Member) => sessionCookie(dependencies, member);

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    other = await registerMember(harness);
    await registerMember(harness);
    await ensureTicketEpochs(harness.context);
    await runGroupBatch(harness.context);
    petition = await publish(harness, author, { slug: "com-sessao", title: "Petição do autor" });
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    app = createApp({ ...dependencies, context: harness.context });
  });
  afterAll(() => harness.close());

  it("sets and clears the cookie only at /api/", async () => {
    const out = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { origin: ORIGIN, cookie: cookie(author) },
    });
    const cleared = out.headers.getSetCookie();
    expect(cleared.some((line) => /^s=;.*Path=\/api\//.test(line))).toBe(true);
    expect(cleared.some((line) => /^s=;.*Path=\/(;|$)/.test(line))).toBe(false);
  });

  it("pages never read the cookie, while the API accepts it", async () => {
    const page = await app.request("/", { headers: { cookie: cookie(author) } });
    expect(await page.text()).toMatch(
      /<a\s+href="\/conta"\s+class="nav-account"\s+id="nav-account"[^>]*>\s*Entrar<\/a/,
    );
    expect((await app.request("/api/account", { headers: { cookie: cookie(author) } })).status).toBe(200);
  });

  it("the author's own views answer a missing petition and someone else's alike", async () => {
    const ask = async (id: string, path: string, body?: unknown) => {
      const response = await app.request(`/api/author/petitions/${id}/${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          origin: ORIGIN,
          cookie: cookie(other),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, error: ((await response.json()) as { error?: string }).error };
    };
    const missing = crypto.randomUUID();
    for (const [path, body] of [
      ["moderation", undefined],
      ["review-request", { message: "" }],
      ["author", undefined],
    ] as const) {
      const theirs = await ask(petition.petitionId, path, body);
      expect(theirs.status).toBeGreaterThanOrEqual(400);
      expect(await ask(missing, path, body)).toEqual(theirs);
    }
    // Before publishing, the editor asks whether an earlier attempt already did; it goes on only on "not found".
    expect((await ask(missing, "author")).error).toBe("petition-not-found");
  });

  it("author pages carry only public data; the document of a hidden petition comes only from the author API", async () => {
    const row = (await harness.context.storage.getPetition(petition.petitionId))!;
    await harness.context.storage.updateModeration(row.id, { ...NO_MODERATION, hidden: true, revision: 1 });
    const list = await (await app.request(`/autor/${petition.petitionId}/lista`)).text();
    const manage = await (await app.request(`/autor/${petition.petitionId}/gerir`)).text();
    // The field to extend the closing date states its earliest and latest day.
    expect(manage).toContain(`min="${addDays(row.closesOn, 1)}"`);
    expect(manage).toContain(`max="${addDays(row.closesOn, harness.context.config.maxExtensionDays)}"`);
    for (const html of [list, manage]) {
      expect(html).not.toContain("Petição do autor");
      expect(html).not.toContain("Texto do pedido");
    }
    expect(
      (await app.request(`/api/author/petitions/${petition.petitionId}/author`, { headers: { cookie: cookie(other) } }))
        .status,
    ).toBe(404);
    const mine = await app.request(`/api/author/petitions/${petition.petitionId}/author`, {
      headers: { cookie: cookie(author) },
    });
    expect(mine.headers.get("cache-control")).toBe("no-store");
    expect(await mine.json()).toMatchObject({ counts: { received: 0, withdrawn: 0 } });
    // The author sees what the public sees: the author's own signature once its slot has closed.
    await harness.closeSlot();
    const later = await app.request(`/api/author/petitions/${petition.petitionId}/author`, {
      headers: { cookie: cookie(author) },
    });
    expect(await later.json()).toMatchObject({
      document: { title: "Petição do autor" },
      counts: { received: 1, withdrawn: 0 },
    });
    await harness.context.storage.updateModeration(row.id, { ...NO_MODERATION, revision: 2 });
    expect(await (await app.request(`/autor/${petition.petitionId}/lista`)).text()).toContain("Petição do autor");
  });

  it("the management page of a removed petition carries its id only, not the address that can echo its title", async () => {
    const removed = await publish(harness, author, { slug: "texto-removido" });
    await harness.database.sql`update petitions set removed_on = ${"2026-10-25"} where id = ${removed.petitionId}`;
    const manage = await app.request(`/autor/${removed.petitionId}/gerir`);
    expect(manage.status).toBe(200);
    const html = await manage.text();
    expect(html).toContain(removed.petitionId);
    expect(html).not.toContain("texto-removido");
  });
});
