// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes, toBase64Url } from "@petitions/crypto";
import { identityCommitment } from "@petitions/crypto/semaphore";
import {
  ensureTicketEpochs,
  fileReport,
  moderatePetition,
  ok,
  requestReportChallenge,
  type CoreContext,
} from "@petitions/core";
import { DEFAULT_TREE_DEPTH } from "@petitions/crypto/semaphore";
import { buildReportProof } from "@petitions/test-helpers/proofs";
import { createHarness, type TestHarness, noChallenge } from "@petitions/test-helpers/integration/harness";
import {
  artifacts,
  groupCommitments,
  nextBatch,
  publish,
  registerMember,
  reportBody,
  type Member,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const ORIGIN = "https://peticoes.test";

describe("reports: an account's anonymous proof, a few a day, and the form starts from the petition", () => {
  let h: TestHarness;
  let app: ReturnType<typeof createApp>;
  let reporter: Member;
  let author: Member;
  const send = async (body: unknown) => {
    const response = await app.request("/api/reports", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, error: ((await response.json()) as { error?: string }).error };
  };
  const reports = async () => (await h.context.storage.listReports({})).length;

  beforeAll(async () => {
    h = await createHarness({ rateLimits: { reportsPerAccountPerDay: 2 } });
    await ensureTicketEpochs(h.context);
    author = await registerMember(h);
    reporter = await registerMember(h);
    await registerMember(h); // the group meets the anonymity floor
    await nextBatch(h);
    await publish(h, author, { slug: "denunciavel", title: "Petição denunciável" });
    const dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: h.clock,
    });
    // The address limit has its own test.
    app = createApp({ ...dependencies, rateLimiter: { ...dependencies.rateLimiter, allow: () => ok(0) } });
  });
  afterAll(() => h?.close());

  it("files a report with no account named, and each daily slot once", async () => {
    const first = await reportBody(h, reporter, { petition: `${ORIGIN}/denunciavel`, slug: "denunciavel" });
    expect(await send(first)).toEqual({ status: 200, error: undefined });
    const [row] = await h.context.storage.listReports({});
    expect(row).toMatchObject({ petitionSlug: "denunciavel", reason: "other" });
    expect(JSON.stringify(row)).not.toContain(reporter.accountId);
    // The same slot again, even with a fresh challenge, is refused; the next one is free.
    expect(await send(await reportBody(h, reporter, { petition: "denunciavel", slot: 0 }))).toEqual({
      status: 429,
      error: "report-slot-used",
    });
    // A used slot is refused on the proof's own tag, before the proof is checked.
    const unchecked = await reportBody(h, reporter, { petition: "denunciavel", slot: 0 });
    const broken = { ...unchecked, proof: { ...unchecked.proof, points: [...unchecked.proof.points].reverse() } };
    expect((await send(broken)).error).toBe("report-slot-used");
    expect((await send(await reportBody(h, reporter, { petition: "denunciavel", slot: 1 }))).status).toBe(200);
    // There are no more slots today.
    expect((await send(await reportBody(h, reporter, { petition: "denunciavel", slot: 2 }))).error).toBe(
      "report-invalid",
    );
    expect(await reports()).toBe(2);
    // The next day, the slots are free again.
    h.clock.advanceDays(1);
    await nextBatch(h);
    expect((await send(await reportBody(h, reporter, { petition: "denunciavel", slot: 0 }))).status).toBe(200);
  });

  it("refuses a proof for another day, a used challenge, unknown petitions and people outside the group", async () => {
    const other = await registerMember(h);
    await nextBatch(h);
    const body = await reportBody(h, other, { petition: "denunciavel" });
    expect((await send({ ...body, day: "2020-01-01" })).error).toBe("report-day-changed");
    expect((await send(body)).status).toBe(200);
    // The challenge was spent with it. One that is spent, or that the site never issued, is refused before
    // the proof is checked.
    const again = await reportBody(h, other, { petition: "denunciavel", slot: 1 });
    expect((await send({ ...again, challenge: body.challenge })).error).toBe("challenge-invalid");
    expect((await send({ ...again, challenge: toBase64Url(randomBytes(32)) })).error).toBe("challenge-invalid");
    expect((await send(await reportBody(h, other, { petition: "nao-existe", slot: 1 }))).error).toBe(
      "petition-not-found",
    );
    // A removed petition is gone from the site: it takes no more reports.
    const removed = await publish(h, author, { slug: "removida" });
    const moderation = (await h.context.storage.getPetition(removed.petitionId))!.moderation;
    const removal = await moderatePetition(h.context, {
      petitionId: removed.petitionId,
      action: "remove",
      category: "spam",
      policyVersion: "1",
      expectedRevision: moderation.revision,
      note: "",
      credentialId: other.credentialId,
      evidence: "{}",
      claim: noChallenge,
    });
    expect(removal.ok).toBe(true);
    expect((await send(await reportBody(h, other, { petition: "removida", slot: 1 }))).error).toBe(
      "petition-not-found",
    );
    // An identity that is not a member can prove only a group of its own making, whose root the site never had.
    const stranger = { ...other, identitySecret: randomBytes(32) };
    stranger.commitment = identityCommitment(stranger.identitySecret);
    const commitments = [...(await groupCommitments(h)), stranger.commitment];
    const refused = await send(await reportBody(h, stranger, { petition: "denunciavel", slot: 1 }, commitments));
    expect(refused).toEqual({ status: 400, error: "root-unknown" });
  });

  it("leaves the challenge unspent when a concurrent report took the slot, so the next slot works", async () => {
    const racer = await registerMember(h);
    await nextBatch(h);
    const petitionId = (await h.context.storage.getPetitionBySlug("denunciavel"))!.id;
    const prove = async (slot: number, challenge: Uint8Array, day: string) =>
      buildReportProof(
        {
          identitySecret: racer.identitySecret,
          commitments: await groupCommitments(h),
          treeDepth: DEFAULT_TREE_DEPTH,
          artifacts,
        },
        { slug: "denunciavel", reason: "other", details: "", day, slot },
        challenge,
      );
    const file = (context: CoreContext, slot: number, challenge: Uint8Array, day: string, proof: unknown) =>
      fileReport(context, {
        petitionId,
        reason: "other",
        details: "",
        day,
        slot,
        challenge,
        proof: proof as never,
      });
    const first = await requestReportChallenge(h.context);
    const second = await requestReportChallenge(h.context);
    // Text the store would not hold as sent is refused by the service too, not only by the route.
    const unheld = { petitionId, reason: "other", details: "a\u0000", day: first.day, slot: 0 } as const;
    expect(await fileReport(h.context, { ...unheld, challenge: first.challenge, proof: {} as never })).toEqual({
      ok: false,
      error: "report-invalid",
    });
    expect((await file(h.context, 0, first.challenge, first.day, await prove(0, first.challenge, first.day))).ok).toBe(
      true,
    );
    // The second report passed the early check before the first one landed (a race), then lost the slot.
    const racing = {
      ...h.context,
      storage: new Proxy(h.context.storage, {
        get: (target, key) => (key === "budgetSpent" ? async () => 0 : Reflect.get(target, key)),
      }),
    } as CoreContext;
    const lost = await file(racing, 0, second.challenge, second.day, await prove(0, second.challenge, second.day));
    expect(lost.ok ? undefined : lost.error).toBe("report-slot-used");
    // Its challenge is still good for the next slot.
    const next = await file(h.context, 1, second.challenge, second.day, await prove(1, second.challenge, second.day));
    expect(next.ok).toBe(true);
  });

  it("starts the form from a petition's page, naming it, and only when it can be shown", async () => {
    const petitionPage = await (await app.request("/denunciavel")).text();
    expect(petitionPage).toContain('href="/denunciar?p=denunciavel"');
    expect(await (await app.request("/ajuda")).text()).toContain('href="/denunciar"');
    const form = await (await app.request("/denunciar?p=denunciavel")).text();
    expect(form).toContain(`value="${ORIGIN}/denunciavel"`);
    expect(form).toContain("Petição denunciável");
    // A hidden petition can be reported by its address, but its text is not shown.
    const hidden = (await h.context.storage.getPetitionBySlug("denunciavel"))!;
    const admin = await registerMember(h);
    expect(
      (
        await moderatePetition(h.context, {
          petitionId: hidden.id,
          action: "unpublish",
          category: "under-review",
          policyVersion: "1",
          expectedRevision: hidden.moderation.revision,
          note: "",
          credentialId: admin.credentialId,
          evidence: "{}",
          claim: noChallenge,
        })
      ).ok,
    ).toBe(true);
    const hiddenForm = await (await app.request("/denunciar?p=denunciavel")).text();
    expect(hiddenForm).toContain(`value="${ORIGIN}/denunciavel"`);
    expect(hiddenForm).not.toContain("Petição denunciável");
    // Anything else is kept as typed, and names nothing.
    const typed = await (await app.request("/denunciar?p=%3Cb%3Ex")).text();
    expect(typed).toContain('value="&lt;b&gt;x"');
  });
});
