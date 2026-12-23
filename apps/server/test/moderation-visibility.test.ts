// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EXPLORE_DEFAULTS,
  isPublicPetition,
  moderatePetition,
  NO_MODERATION,
  today,
  type ExploreStatus,
  type ModerationState,
} from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness, noChallenge } from "@petitions/test-helpers/integration/harness";
import {
  prepareSignature,
  publish,
  registerMember,
  retrieve,
  sign,
  submitBody,
  transition,
  withdraw,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const STATES: Record<string, Partial<ModerationState>> = {
  publica: {},
  escondida: { hidden: true, signaturesBlocked: true },
  bloqueada: { signaturesBlocked: true },
  removida: { removedOn: "2026-10-25", signaturesBlocked: true },
};

describe("moderation: one visibility rule on every surface", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  let author: Member;
  let alice: Member;
  let bruno: Member;
  const petitions: Record<string, PublishedPetition> = {};

  const moderate = async (slug: string, change: Partial<ModerationState>) => {
    const row = (await harness.context.storage.getPetitionBySlug(slug))!;
    await harness.context.storage.updateModeration(row.id, {
      ...NO_MODERATION,
      ...change,
      revision: row.moderation.revision + 1,
    });
  };
  const listed = async (status: ExploreStatus) =>
    (
      await harness.context.storage.explorePetitions({
        ...EXPLORE_DEFAULTS,
        status,
        order: "title",
        today: today(harness.context),
        pageSize: 20,
      })
    ).rows.map((row) => row.slug);

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    alice = await registerMember(harness);
    bruno = await registerMember(harness);
    await openLog(harness); // logged, so the members count toward the floor
    for (const slug of Object.keys(STATES)) {
      petitions[slug] = await publish(harness, author, { slug, title: `Petição ${slug}` });
      // Alice signs every petition while it is still public.
      expect((await sign(harness, alice, petitions[slug]!, { fullName: "Alice Lopes" })).ok).toBe(true);
    }
    for (const [slug, state] of Object.entries(STATES)) if (Object.keys(state).length) await moderate(slug, state);
    app = createApp(
      await buildDependencies({
        config: harness.context.config,
        region: portugal,
        storage: harness.context.storage,
        serverSecret: randomBytes(32),
        mailer: createCaptureMailer(),
        clock: harness.clock,
      }),
    );
  });
  afterAll(() => harness.close());

  it("lists hidden and removed petitions under no filter, and blocked ones only as finished", async () => {
    expect(await listed("all")).toEqual(["bloqueada", "publica"]);
    expect(await listed("open")).toEqual(["publica"]);
    expect(await listed("finished")).toEqual(["bloqueada"]);
    const page = await (await app.request("/?estado=todas")).text();
    expect(page).toContain("Assinaturas bloqueadas pelo site");
    expect(page).not.toContain("Petição escondida");
    expect(page).not.toContain("Petição removida");
  });

  it("answers every public page and document by the rule", async () => {
    const expected: Record<string, Record<string, number>> = {
      publica: {
        "": 200,
        "/partilhar": 200,
        "/partilhar/qr.png": 200,
        "/documento.json": 200,
        "/assinar": 200,
        "/retirar": 200,
      },
      bloqueada: {
        "": 200,
        "/partilhar": 200,
        "/partilhar/qr.png": 200,
        "/documento.json": 200,
        "/assinar": 200,
        "/retirar": 200,
      },
      escondida: {
        "": 404,
        "/partilhar": 404,
        "/partilhar/qr.png": 404,
        "/documento.json": 404,
        "/assinar": 404,
        "/retirar": 200,
      },
      removida: {
        "": 410,
        "/partilhar": 410,
        "/partilhar/qr.png": 410,
        "/documento.json": 410,
        "/assinar": 410,
        "/retirar": 410,
      },
    };
    for (const [slug, paths] of Object.entries(expected))
      for (const [suffix, status] of Object.entries(paths))
        expect([slug, suffix, (await app.request(`/${slug}${suffix}`)).status]).toEqual([slug, suffix, status]);
    for (const [slug, status] of Object.entries({ publica: 200, bloqueada: 200, escondida: 404, removida: 410 })) {
      for (const surface of ["document", "retrievals", "changes"])
        expect([
          slug,
          surface,
          (await app.request(`/api/petitions/${petitions[slug]!.petitionId}/${surface}`)).status,
        ]).toEqual([slug, surface, status]);
      // Public reference codes are the explicit exception; no document/export assertions are included.
      expect((await app.request(`/api/petitions/${petitions[slug]!.petitionId}/submissions-log`)).status).toBe(200);
    }
  });

  it("says in the reader's words that a petition was removed, in the shape of every other refusal", async () => {
    const removed = petitions["removida"]!;
    for (const path of [`/api/petitions/${removed.petitionId}/document`, "/removida/documento.json"])
      expect(await (await app.request(path)).json()).toEqual({
        error: "petition-removed",
        message: "Petição retirada pelo site",
      });
  });

  it("hides the author's details pages and keeps hidden petitions off the author's public profile", async () => {
    expect(await (await app.request("/escondida/autor")).text()).toContain("Petição em revisão");
    expect((await app.request("/removida/autor")).status).toBe(410);
    const contact = await app.request("/escondida/autor/contacto", {
      method: "POST",
      headers: { origin: harness.context.config.site.origin },
    });
    expect(contact.status).toBe(404);
    const profile = (await harness.context.storage.listPetitionsByAuthor(author.accountId))
      .filter(isPublicPetition)
      .map((row) => row.slug)
      .sort();
    expect(profile).toEqual(["bloqueada", "publica"]);
  });

  it("tells visitors why, and keeps the withdrawal page working while hidden", async () => {
    const hidden = await (await app.request("/escondida")).text();
    expect(hidden).toContain("Petição em revisão");
    expect(hidden).toContain('href="/escondida/retirar"');
    expect(hidden).not.toContain("Petição escondida");
    const removed = await (await app.request("/removida")).text();
    expect(removed).toContain("Petição retirada pelo site");
    expect(removed).toContain('href="/ajuda#oficial"');
    const withdrawal = await app.request("/escondida/retirar");
    expect(withdrawal.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await withdrawal.text()).toContain("Esta petição está em revisão e não está visível ao público.");
    const blocked = await (await app.request("/bloqueada")).text();
    expect(blocked).toContain("O site deixou de aceitar novas assinaturas nesta petição.");
    expect(blocked).not.toContain('href="/bloqueada/assinar');
    expect(await (await app.request("/bloqueada/assinar")).text()).toContain(
      "O site deixou de aceitar novas assinaturas nesta petição.",
    );
  });

  it("refuses new signatures unless public and unblocked, and accepts withdrawals unless removed", async () => {
    for (const [slug, ok] of Object.entries({ publica: true, bloqueada: false, escondida: false, removida: false }))
      expect([slug, (await sign(harness, bruno, petitions[slug]!, { fullName: "Bruno Costa" })).ok]).toEqual([
        slug,
        ok,
      ]);
    for (const [slug, ok] of Object.entries({ bloqueada: true, escondida: true, removida: false }))
      expect([slug, (await withdraw(harness, alice, petitions[slug]!)).result.ok]).toEqual([slug, ok]);
  });

  it("checks the state when the signature arrives, not when it was prepared (pending email signatures)", async () => {
    await moderate("publica", {});
    const prepared = await prepareSignature(harness, alice, petitions["publica"]!, { fullName: "Alice Lopes" });
    await moderate("publica", { signaturesBlocked: true });
    const outcome = await submitBody(harness, prepared.body);
    expect(outcome).toEqual({ ok: false, error: "petition-closed" });
    await moderate("publica", {});
  });

  it("shows logged moderation actions in the petition's public history", async () => {
    const row = (await harness.context.storage.getPetitionBySlug("publica"))!;
    const result = await moderatePetition(harness.context, {
      petitionId: row.id,
      action: "block",
      category: "spam",
      policyVersion: "pt-1",
      expectedRevision: row.moderation.revision,
      note: "Nota privada",
      credentialId: "admin-credential",
      evidence: "{}",
      claim: noChallenge,
    });
    expect(result.ok).toBe(true);
    const page = await (await app.request("/publica")).text();
    expect(page).toContain("Novas assinaturas bloqueadas pelo site (Spam)");
    expect(page).not.toContain("Nota privada");
    await moderate("publica", {});
  });

  it("keeps the list for the author while hidden, and closes everything after removal", async () => {
    expect((await retrieve(harness, author, petitions["escondida"]!)).submissions.length).toBeGreaterThan(0);
    await expect(retrieve(harness, author, petitions["removida"]!)).rejects.toThrow("retrieve-not-allowed");
    expect((await transition(harness, author, petitions["removida"]!, { kind: "close" })).ok).toBe(false);
  });

  it("offers neither withdrawal nor the list once a petition's signatures are erased", async () => {
    const { petitionId } = petitions["publica"]!;
    const { storage } = harness.context;
    await storage.updateLifecycle(petitionId, { ...(await storage.getPetition(petitionId))!, state: "purged" });
    for (const path of ["/publica/retirar", `/autor/${petitionId}/lista`])
      expect(await (await app.request(path)).text()).toContain("As assinaturas desta petição foram apagadas.");
  });
});
