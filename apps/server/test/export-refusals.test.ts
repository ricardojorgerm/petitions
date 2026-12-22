// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { logSlotAt, NO_MODERATION, type RetrievalKind } from "@petitions/core";
import { sealStatement } from "@petitions/core/statement";
import { exportChallenge, fromBase64Url, randomBytes, toBase64Url } from "@petitions/crypto";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  sessionCookie,
  sign,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

describe("author export downloads", () => {
  let h: TestHarness;
  let author: Member;
  let app: ReturnType<typeof createApp>;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  const post = (petitionId: string, path: string, body: unknown = {}) =>
    app.request(`/api/author/petitions/${petitionId}/${path}?lang=en`, {
      method: "POST",
      headers: {
        origin: h.context.config.site.origin,
        cookie: sessionCookie(dependencies, author),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const generic = () => dependencies.translator("en").t("error.generic");
  const get = (path: string) => app.request(path, { headers: { cookie: sessionCookie(dependencies, author) } });

  async function startExport(petition: PublishedPetition, kind: RetrievalKind) {
    const prepared = (await (await post(petition.petitionId, "export/prepare")).json()) as {
      exportNo: number;
      nonce: string;
    };
    const challenge = await exportChallenge(
      petition.petitionId,
      petition.versionHash,
      prepared.exportNo,
      kind,
      fromBase64Url(prepared.nonce),
    );
    const confirmed = await post(petition.petitionId, "export", {
      kind,
      exportNo: prepared.exportNo,
      nonce: prepared.nonce,
      assertion: h.fakeAssertion(author.credentialId, challenge),
    });
    expect(confirmed.status).toBe(200);
    const { resumeToken } = (await confirmed.json()) as { resumeToken: string };
    return `/api/author/exports/${resumeToken}`;
  }

  beforeAll(async () => {
    h = await createHarness();
    author = await registerMember(h);
    dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      clock: h.clock,
      mailer: createCaptureMailer(),
      serverSecret: randomBytes(32),
    });
    dependencies.context.assertions = h.context.assertions;
    app = createApp(dependencies);
  });
  afterAll(async () => h?.close());

  it("downloads a full list a page at a time, holding every signature the closed slots show", async () => {
    const signers = [await registerMember(h), await registerMember(h)];
    await openLog(h);
    const p = await publish(h, author, { slug: "full-list" });
    for (const signer of signers) expect((await sign(h, signer, p, { fullName: "Synthetic Signer" })).ok).toBe(true);
    await h.closeSlot();
    const path = await startExport(p, "full");
    const response = await get(path);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    const list = (await response.json()) as {
      petitionId: string;
      exportNo: number;
      submissions: unknown[];
      notices: [];
    };
    // A short list is one page, which links to no other.
    expect(list).toMatchObject({ petitionId: p.petitionId, exportNo: 1, kind: "full", notices: [], next: null });
    expect(list.submissions).toHaveLength(await h.context.storage.countLoggedSubmissions(p.petitionId));
    expect(list.submissions.length).toBeGreaterThanOrEqual(signers.length);
    expect(list.submissions[0]).toEqual({
      ciphertext: expect.any(String),
      sealedStatement: expect.any(String),
      exportNo: 1,
      receivedDay: expect.any(String),
    });
    for (const after of ["", "1", "1.not-a-row", "-1.00000000-0000-4000-8000-000000000000"]) {
      const refused = await get(`${path}?after=${after}`);
      expect(refused.status).toBe(400);
    }
  });

  it.each(["full", "supplementary"] as const)(
    "serves the %s export's withdrawal notices once in order across bounded pages",
    async (kind) => {
      const p = await publish(h, author, { slug: `notices-${kind}`, guestSignatures: true });
      const addNotices = async (count: number) => {
        const { day, slotNo, slotMinutes } = logSlotAt(h.context, h.clock.now());
        const notices = await Promise.all(
          Array.from({ length: count }, async () => ({
            id: crypto.randomUUID(),
            sealedStatement: await sealStatement(p.keys.publicKey, p.versionHash, {
              kind: "withdrawal",
              signer: "guest",
              data: { proof: { kind: "secret", secret: toBase64Url(randomBytes(16)) } },
            }),
          })),
        );
        for (const notice of notices)
          await h.context.storage.insertWithdrawalNotice({
            ...notice,
            petitionId: p.petitionId,
            exportNo: null,
            receivedDay: day,
            slotNo,
            slotMinutes,
          });
        return notices
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(({ sealedStatement }) => ({
            sealedStatement: toBase64Url(sealedStatement),
            receivedDay: day,
          }));
      };
      const earlier = await addNotices(1);
      await h.closeSlot();
      await startExport(p, "full");
      h.clock.advanceDays(1);
      const current = await addNotices(260);
      h.clock.advanceDays(1);
      const nextDay = await addNotices(241);
      await h.closeSlot();

      // Another notice is still in an open slot when export 2 is confirmed. Export 3 stamps it before page two.
      h.clock.advanceMinutes(h.context.settings().slotMinutes - 1);
      await addNotices(1);
      const path = await startExport(p, kind);
      const readPage = async (url: string) => {
        const response = await get(url);
        expect(response.status).toBe(200);
        const page = (await response.json()) as {
          submissions: { ciphertext: string }[];
          notices: { sealedStatement: string; receivedDay: string; exportNo: number }[];
          next: string | null;
        };
        expect(page).toMatchObject({ petitionId: p.petitionId, exportNo: 2, kind });
        expect(page.notices.length + page.submissions.length).toBeLessThanOrEqual(500);
        return page;
      };
      const first = await readPage(path);
      expect(first.next).toBeTruthy();
      await h.closeSlot();
      await startExport(p, "full");

      const notices = [...first.notices];
      const submissions = [...first.submissions];
      const visited = new Set([path]);
      for (let next = first.next; next;) {
        expect(visited.has(next)).toBe(false);
        visited.add(next);
        const page = await readPage(next);
        notices.push(...page.notices);
        submissions.push(...page.submissions);
        next = page.next;
      }
      expect(notices).toEqual([
        ...(kind === "full" ? earlier.map((notice) => ({ ...notice, exportNo: 1 })) : []),
        ...[...current, ...nextDay].map((notice) => ({ ...notice, exportNo: 2 })),
      ]);
      expect(submissions.map((row) => row.ciphertext)).toEqual([toBase64Url(p.authorCiphertext)]);
    },
  );

  it("says the list can no longer be downloaded once the petition was removed", async () => {
    const p = await publish(h, author, { slug: "removed-list" });
    await h.context.storage.updateModeration(p.petitionId, { ...NO_MODERATION, removedOn: "2026-10-25", revision: 1 });
    const response = await post(p.petitionId, "export/prepare");
    expect(response.status).toBe(409);
    expect(((await response.json()) as { message: string }).message).not.toBe(generic());
  });
});
