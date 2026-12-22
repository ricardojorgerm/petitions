// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { automatedUnpublish, moderatePetition, type ModerationRequest } from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness, noChallenge, logged } from "@petitions/test-helpers/integration/harness";
import {
  nextBatch,
  publish,
  registerMember,
  reportBody,
  type Member,
  sessionCookie,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const ORIGIN = "https://peticoes.test";

describe("automated checks: hide for review only, disclosed, and a person decides", () => {
  let h: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  let admin: Member;
  let author: Member;
  const session = (member: Member) => sessionCookie(dependencies, member);
  const get = async (path: string, member: Member) =>
    (await app.request(path, { headers: { origin: ORIGIN, cookie: session(member) } })).json() as Promise<
      Record<string, unknown>
    >;
  const fresh = async (slug: string) => (await publish(h, author, { slug })).petitionId;
  const revision = async (id: string) => (await h.context.storage.getPetition(id))!.moderation.revision;
  const hide = async (id: string, category = "spam" as const) =>
    automatedUnpublish(h.context, { petitionId: id, category, expectedRevision: await revision(id), checkId: "c-1" });
  const person = async (id: string, action: ModerationRequest["action"], category: string | null) =>
    moderatePetition(h.context, {
      petitionId: id,
      action,
      category: category as ModerationRequest["category"],
      policyVersion: "1",
      expectedRevision: await revision(id),
      note: "",
      credentialId: admin.credentialId,
      evidence: "{}",
      claim: noChallenge,
    });

  beforeAll(async () => {
    h = await createHarness({ moderation: { automatedHidesPerDay: 3 } });
    admin = await registerMember(h);
    author = await registerMember(h);
    await h.context.storage.putAdministrator({ accountId: admin.accountId, setupPending: false, setupExpiresAt: null });
    dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: h.clock,
    });
    app = createApp({ ...dependencies, context: h.context });
  });
  afterAll(() => h?.close());

  it("hides for review in a clear category and says so in the history and the public log", async () => {
    const id = await fresh("auto-hidden");
    const outcome = await hide(id);
    expect(outcome.ok).toBe(true);
    expect((await h.context.storage.getPetition(id))!.moderation.hidden).toBe(true);
    const change = (await h.context.storage.listPetitionChanges(id)).at(-1)!;
    // The suspicion is not published: publicly it is only under review until a person gives a reason.
    expect(JSON.parse(change.content)).toEqual({ action: "unpublish", category: "under-review", automated: true });
    expect(JSON.parse(change.evidence)).toEqual({ by: "moderation" });
    const [recorded] = await h.context.storage.listModerationActions(id);
    expect(recorded).toMatchObject({ category: "under-review" });
    expect(JSON.parse(recorded!.evidence)).toMatchObject({ suspected: "spam" });
    await h.closeSlot();
    const [entry] = await logged(h, "moderation", id);
    expect(entry).toMatchObject({ action: "unpublish", category: "under-review", automated: true });
    expect(JSON.stringify(entry)).not.toContain("spam");
    // The author is told it was automated.
    const own = (await get(`/api/author/petitions/${id}/moderation`, author)).actions as { automated: boolean }[];
    expect(own).toEqual([expect.objectContaining({ action: "unpublish", automated: true })]);
  });

  it("refuses unclear categories, petitions already hidden, and anything after a person's decision", async () => {
    const other = await fresh("auto-other");
    for (const category of ["other", "under-review"] as const) {
      const outcome = await automatedUnpublish(h.context, {
        petitionId: other,
        category: category as never,
        expectedRevision: await revision(other),
        checkId: "c-2",
      });
      expect(outcome.ok ? undefined : outcome.error).toBe("request-invalid");
    }
    const twice = await fresh("auto-twice");
    expect((await hide(twice)).ok).toBe(true);
    const again = await hide(twice);
    expect(again.ok ? undefined : again.error).toBe("moderation-not-allowed");
    const decided = await fresh("auto-decided");
    expect((await person(decided, "unpublish", "under-review")).ok).toBe(true);
    expect((await person(decided, "republish", null)).ok).toBe(true);
    const refused = await hide(decided);
    expect(refused.ok ? undefined : refused.error).toBe("automated-not-allowed");
  });

  it("stops at the daily cap", async () => {
    // Two hides so far today (auto-hidden, auto-twice); the cap is three.
    expect((await hide(await fresh("auto-third"))).ok).toBe(true);
    const capped = await hide(await fresh("auto-fourth"));
    expect(capped.ok ? undefined : capped.error).toBe("automated-limit");
  });

  it("lets a person uphold a hidden petition, and only a hidden one", async () => {
    // The queue's automated section exists only where a check module runs.
    dependencies.moderationChecks = {
      signals: async () => [],
      status: async () => ({ label: "checks", healthy: true, lastRun: null, hiddenToday: 0 }),
    };
    app = createApp({ ...dependencies, context: h.context });
    const visible = await fresh("uphold-visible");
    const refused = await person(visible, "uphold", "spam");
    expect(refused.ok ? undefined : refused.error).toBe("moderation-not-allowed");
    const [queued] = (await get("/api/account/admin/queue", admin)).automated as { slug: string; category: string }[];
    // The administrator sees what the check suspected, to confirm or not.
    expect(queued).toMatchObject({ category: "spam" });
    const upheld = (await h.context.storage.getPetitionBySlug("auto-hidden"))!.id;
    expect((await person(upheld, "uphold", "spam")).ok).toBe(true);
    expect((await h.context.storage.getPetition(upheld))!.moderation.hidden).toBe(true);
    const slugs = ((await get("/api/account/admin/queue", admin)).automated as { slug: string }[]).map(
      (row) => row.slug,
    );
    expect(slugs).not.toContain("auto-hidden");
    expect(slugs).toContain("auto-twice");
    delete dependencies.moderationChecks;
    app = createApp({ ...dependencies, context: h.context });
    expect((await get("/api/account/admin/queue", admin)).automated).toBeUndefined();
  });

  it("passes a module's findings and status to the administrator, and to no one else", async () => {
    const signals = vi.fn(async () => [
      { category: "spam" as const, summary: "Advertising.", confidence: 0.7, day: "2026-11-03" },
    ]);
    dependencies.moderationChecks = {
      signals,
      status: async () => ({ label: "checks", healthy: true, lastRun: null, hiddenToday: 2 }),
    };
    app = createApp({ ...dependencies, context: h.context });
    const recent = (await get("/api/account/admin/recent?days=7", admin)).petitions as {
      slug: string;
      signals: unknown[];
    }[];
    expect(recent.find((row) => row.slug === "uphold-visible")!.signals).toHaveLength(1);
    expect((await get("/api/account/admin/checks", admin)).checks).toMatchObject({ hiddenToday: 2 });
    expect((await get("/api/account/admin/petitions?ref=uphold-visible", admin)).signals).toHaveLength(1);
    const forbidden = await app.request("/api/account/admin/queue", {
      headers: { origin: ORIGIN, cookie: session(author) },
    });
    expect(forbidden.status).toBe(403);
    // The terms say what the checks read and may do only when a deployment runs them.
    expect(await (await app.request("/termos?lang=en")).text()).toContain("automated checks may hide it");
    delete dependencies.moderationChecks;
    app = createApp({ ...dependencies, context: h.context });
    expect(await (await app.request("/termos?lang=en")).text()).toContain("without automated means");
  });

  it("keeps an automated hide in the queue however many actions come after it", async () => {
    dependencies.moderationChecks = {
      signals: async () => [],
      status: async () => ({ label: "checks", healthy: true, lastRun: null, hiddenToday: 0 }),
    };
    app = createApp({ ...dependencies, context: h.context });
    // Six hundred later decisions on another petition push every hide out of any "recent actions" window.
    const other = await publish(h, author, { slug: "decided-often" });
    await h.database
      .sql`insert into moderation_actions (id, petition_id, action, category, policy_version, actor, credential_id, evidence, revision, day)
      select gen_random_uuid(), ${other.petitionId}, 'unblock', null, '1', 'person', ${admin.credentialId}, '{}', n, ${h.clock.now().toISOString().slice(0, 10)}
      from generate_series(1, 600) n`;
    const slugs = ((await get("/api/account/admin/queue", admin)).automated as { slug: string }[]).map(
      (row) => row.slug,
    );
    expect(slugs).toContain("auto-twice");
    // One a person decided on, or one no longer hidden, is not waiting.
    expect(slugs).not.toContain("auto-hidden");
    delete dependencies.moderationChecks;
    app = createApp({ ...dependencies, context: h.context });
  });

  it("tells a check module about public reports and author review requests, without delaying them", async () => {
    const filed = vi.fn(async (_input: { petitionId: string; reportId: string; fromAuthor: boolean }) => {});
    dependencies.onReportFiled = filed;
    app = createApp({ ...dependencies, context: h.context });
    const reporter = await registerMember(h);
    await nextBatch(h);
    const filedReport = await app.request("/api/reports", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(
        await reportBody(h, reporter, { petition: "uphold-visible", reason: "spam", details: "Publicidade." }),
      ),
    });
    expect(filedReport.status).toBe(200);
    const hidden = (await h.context.storage.getPetitionBySlug("auto-twice"))!.id;
    const requested = await app.request(`/api/author/petitions/${hidden}/review-request`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: session(author), "content-type": "application/json" },
      body: JSON.stringify({ message: "O texto cumpre os termos." }),
    });
    expect([requested.status, await requested.clone().text()]).toEqual([200, expect.any(String)]);
    await vi.waitFor(() => expect(filed).toHaveBeenCalledTimes(2));
    expect(filed.mock.calls.map(([input]) => input.fromAuthor)).toEqual([false, true]);
    delete dependencies.onReportFiled;
  });

  it("holds the daily cap when automated hides on different petitions run at the same time", async () => {
    h.clock.advanceDays(1);
    const ids = [];
    for (let n = 0; n < 6; n++) ids.push(await fresh(`auto-concurrent-${n}`));
    const revisions = await Promise.all(ids.map(revision));
    const outcomes = await Promise.all(
      ids.map((petitionId, n) =>
        automatedUnpublish(h.context, {
          petitionId,
          category: "spam",
          expectedRevision: revisions[n]!,
          checkId: `c-concurrent-${n}`,
        }),
      ),
    );
    // The cap is three a day: exactly three hide, the rest are refused.
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(3);
    expect(outcomes.filter((outcome) => !outcome.ok && outcome.error === "automated-limit")).toHaveLength(3);
  });
});
