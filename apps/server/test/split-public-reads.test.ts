// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What a public reader is served in split mode, where public pages read the public read schema: nothing a row
 * withholds, and a hidden or a removed petition as such at once, with no publication in between.
 */
import { expect, it } from "vitest";
import { moderatePetition } from "@petitions/core";
import { randomBytes, toBase64Url, toHex, utf8 } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { publish, registerMember, removePetition } from "@petitions/test-helpers/integration/actors";
import { createHarness, noChallenge } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals, splitPublication } from "@petitions/test-helpers/integration/scratch";
import { createApp } from "../src/app.ts";
import { attachSplitPublication, buildDependencies } from "../src/dependencies.ts";

it.skipIf(!hasScratchJournals)(
  "serves no withheld value, and a hidden or removed petition as such at once",
  async () => {
    const h = await createHarness();
    const { sql } = h.database;
    try {
      const author = await registerMember(h);
      await registerMember(h);
      await registerMember(h);
      await h.closeSlot();
      const kept = await publish(h, author, { slug: "fica", title: "Fica Mantida" });
      const hidden = await publish(h, author, { slug: "oculta", title: "Oculta Zyxwvutsrq" });
      const removed = await publish(h, author, { slug: "removida", title: "Removida Zyxwvutsrq" });
      await h.closeSlot();
      const split = await splitPublication({ main: sql, context: h.context });
      h.context.intake = split.intake;
      const dependencies = await buildDependencies({
        config: h.context.config,
        storage: h.context.storage,
        clock: h.clock,
        region: portugal,
        serverSecret: randomBytes(32),
        mailer: { send: async () => undefined },
      });
      attachSplitPublication(dependencies, split);
      const app = createApp(dependencies);
      const get = async (path: string) => {
        const response = await app.request(path);
        return { status: response.status, body: await response.text() };
      };

      // A private value in every withheld column, then a publication, which copies the groups.
      const canary = "Qwertycanary";
      const bytes = utf8(canary);
      await sql`update petitions set privkey_wraps = ${JSON.stringify([{ credentialId: canary, wrap: canary }])}::text::jsonb`;
      await sql`update ticket_epoch_keys set private_key_sealed = ${bytes}`;
      await sql`update groups set started_by = ${canary}, evidence = ${canary}`;
      await sql`insert into retrievals (petition_id, export_no, kind, submission_count, notice_count,
          author_assertion, resume_token_hash, resume_expires, day)
        values (${kept.petitionId}, 1, 'full', 0, 0, '{}', ${bytes}, '2031-07-09T03:04:05Z', '2026-10-25')`;
      h.clock.advanceMinutes(h.context.settings().slotMinutes);
      await split.publish(h.context);
      const served = await Promise.all(
        [
          "/",
          "/?q=Mantida",
          "/fica",
          "/fica/documento.json",
          "/registos",
          `/api/petitions/${kept.petitionId}/document`,
          `/api/petitions/${kept.petitionId}/retrievals`,
          `/api/petitions/${kept.petitionId}/changes`,
          "/api/tickets/keys",
          "/api/groups/members",
          "/api/groups/members/operations",
        ].map(get),
      );
      expect(served.map(({ status }) => status)).toEqual(served.map(() => 200));
      const text = served.map(({ body }) => body).join("\n");
      expect(text).toContain("Fica Mantida");
      expect(text).toContain('"exportNo":1');
      for (const secret of [canary, toHex(bytes), toBase64Url(bytes), "2031-07-09"]) expect(text).not.toContain(secret);

      // Hidden, then removed: no publication runs before the reads below.
      expect((await get("/?q=Zyxwvutsrq")).body).toMatch(/Oculta.*Removida|Removida.*Oculta/s);
      const hide = await moderatePetition(h.context, {
        petitionId: hidden.petitionId,
        action: "unpublish",
        category: "under-review",
        policyVersion: "pt-1",
        expectedRevision: 0,
        note: "",
        credentialId: author.credentialId,
        evidence: "{}",
        claim: noChallenge,
      });
      expect(hide.ok).toBe(true);
      expect((await removePetition(h, removed, author)).ok).toBe(true);
      expect((await get("/oculta")).status).toBe(404);
      expect((await get("/oculta/retirar")).status).toBe(200);
      expect((await get(`/api/petitions/${hidden.petitionId}/document`)).status).toBe(404);
      const gone = await get("/removida");
      expect(gone.status).toBe(410);
      expect(gone.body).not.toContain("Zyxwvutsrq");
      expect((await get(`/api/petitions/${removed.petitionId}/document`)).status).toBe(410);
      expect((await get(`/api/petitions/${removed.petitionId}/changes`)).body).not.toContain("Zyxwvutsrq");
      const found = await get("/?q=Zyxwvutsrq");
      expect(found.status).toBe(200);
      expect(found.body).not.toMatch(/Oculta|Removida/);
      // What a public read finds of the removed petition is blank.
      const blank = await split.readSnapshot(async () => [
        await split.publicStorage.getPetition(removed.petitionId),
        await split.publicStorage.getPetitionVersion(removed.petitionId),
      ]);
      expect(blank).toMatchObject([{ title: "", summary: "", recipient: "", privateKeyWraps: [] }, { document: null }]);
    } finally {
      await h.close();
    }
  },
  120_000,
);
