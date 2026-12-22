// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { moderatePetition, schedulerTick, today, type ModerationRequest } from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { createHarness, type TestHarness, noChallenge } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  reportBody,
  sign,
  type Member,
  type PublishedPetition,
  sessionCookie,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

const ORIGIN = "https://peticoes.test";

describe("report queue, alert, petition lookup and the author's view", () => {
  let harness: TestHarness;
  let dependencies: Awaited<ReturnType<typeof buildDependencies>>;
  let app: ReturnType<typeof createApp>;
  let admin: Member;
  let author: Member;
  let petition: PublishedPetition;
  const alerts: string[] = [];

  const session = (member: Member, minutesAgo = 0) => sessionCookie(dependencies, member, { minutesAgo });
  const call = async (method: string, path: string, cookie?: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      headers: response.headers,
      json: (await response.json()) as Record<string, unknown>,
    };
  };
  // Reports are filed by a member with an anonymous proof, one daily place each.
  let reporter: Member;
  let slot = 0;
  const report = async (petitionField: string, details: string) => {
    const body = await reportBody(harness, reporter, {
      petition: petitionField,
      slug: "denunciada",
      reason: "hate",
      details,
      slot: slot++,
    });
    const response = await app.request("/api/reports", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  };
  const action = (overrides: Partial<ModerationRequest>): ModerationRequest => ({
    petitionId: petition.petitionId,
    action: "unpublish",
    category: "under-review",
    policyVersion: "1",
    expectedRevision: 0,
    note: "",
    credentialId: admin.credentialId,
    evidence: "{}",
    claim: noChallenge,
    ...overrides,
  });

  beforeAll(async () => {
    harness = await createHarness();
    admin = await registerMember(harness);
    author = await registerMember(harness);
    const alice = await registerMember(harness);
    reporter = alice;
    await openLog(harness); // logged, so the members count toward the floor
    petition = await publish(harness, author, { slug: "denunciada", title: "Petição denunciada" });
    expect((await sign(harness, alice, petition, { fullName: "Alice Lopes" })).ok).toBe(true);
    await harness.context.storage.putAdministrator({
      accountId: admin.accountId,
      setupPending: false,
      setupExpiresAt: null,
    });
    dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
      alert: (line) => alerts.push(line),
    });
    app = createApp({ ...dependencies, context: harness.context });
  });
  afterAll(() => harness.close());

  it("alerts with the count and age only, when a report reaches an empty queue", async () => {
    await report(`${ORIGIN}/denunciada`, "Texto com ódio contra um grupo.");
    expect(alerts).toEqual(["reports-open count=1 oldest-days=0"]);
    await report("denunciada", "Outra denúncia.");
    expect(alerts).toHaveLength(1);
  });

  it("lists the queue by state for the administrator only, and moves reports through it", async () => {
    expect((await call("GET", "/api/account/admin/reports", session(author))).status).toBe(403);
    const open = await call("GET", "/api/account/admin/reports", session(admin));
    expect(open.headers.get("cache-control")).toBe("no-store");
    const reports = open.json["reports"] as { id: string; petitionSlug: string; details: string; status: string }[];
    expect(reports.map((row) => [row.petitionSlug, row.status])).toEqual([
      ["denunciada", "open"],
      ["denunciada", "open"],
    ]);
    // Changing a report's state needs a recent verification.
    expect(
      (await call("POST", `/api/account/admin/reports/${reports[0]!.id}`, session(admin, 30), { status: "review" }))
        .status,
    ).toBe(403);
    expect(
      (await call("POST", `/api/account/admin/reports/${reports[0]!.id}`, session(admin), { status: "review" })).status,
    ).toBe(200);
    const inReview = await call("GET", "/api/account/admin/reports?estado=review", session(admin));
    expect((inReview.json["reports"] as unknown[]).length).toBe(1);
    // A report that is not there, under any spelling, is not found.
    for (const id of [crypto.randomUUID(), "not-a-report"])
      expect(
        (await call("POST", `/api/account/admin/reports/${id}`, session(admin), { status: "review" })).status,
      ).toBe(404);
  });

  it("links open reports to the action taken, and shows the petition (hidden text included) without signer data", async () => {
    expect((await moderatePetition(harness.context, action({ note: "Rever o texto." }))).ok).toBe(true);
    const lookup = await call(
      "GET",
      `/api/account/admin/petitions?ref=${encodeURIComponent(`${ORIGIN}/denunciada`)}`,
      session(admin),
    );
    expect(lookup.status).toBe(200);
    expect(lookup.headers.get("cache-control")).toBe("no-store");
    expect(lookup.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(lookup.json).toMatchObject({
      slug: "denunciada",
      moderation: { hidden: true, revision: 1 },
      actions: ["uphold", "republish", "block", "remove"],
      text: { title: "Petição denunciada" },
      history: [{ action: "unpublish", category: "under-review", note: "Rever o texto." }],
    });
    expect((lookup.json["reports"] as { actionId: string | null }[]).every((row) => row.actionId !== null)).toBe(true);
    const serialized = JSON.stringify(lookup.json);
    for (const field of ["ciphertext", "sealedStatement", "privateKeyWraps", "evidence"])
      expect(serialized).not.toContain(field);
    expect((await call("GET", `/api/account/admin/petitions?ref=${petition.petitionId}`, session(admin))).status).toBe(
      200,
    );
    expect((await call("GET", "/api/account/admin/petitions?ref=nao-existe", session(admin))).status).toBe(404);
    const log = await call("GET", "/api/account/admin/log", session(admin));
    expect(log.json["actions"]).toEqual([
      {
        petitionId: petition.petitionId,
        action: "unpublish",
        category: "under-review",
        day: today(harness.context),
        credentialId: admin.credentialId,
        automated: false,
      },
    ]);
  });

  it("shows the author each action with its note, and files one review request at a time", async () => {
    // To anyone else the petition is not there.
    expect((await call("GET", `/api/author/petitions/${petition.petitionId}/moderation`, session(admin))).status).toBe(
      404,
    );
    const view = await call("GET", `/api/author/petitions/${petition.petitionId}/moderation`, session(author));
    expect(view.json).toEqual({
      moderation: { hidden: true, signaturesBlocked: false, removedOn: null, revision: 1 },
      actions: [
        {
          action: "unpublish",
          category: "under-review",
          day: today(harness.context),
          note: "Rever o texto.",
          policyVersion: "1",
          automated: false,
        },
      ],
      reviewRequests: [],
    });
    // Close the queue so the review request reaches an empty one and alerts.
    for (const row of await harness.context.storage.listReports({}))
      await harness.context.storage.setReportStatus(row.id, "closed", today(harness.context));
    alerts.length = 0;
    expect(
      (
        await call("POST", `/api/author/petitions/${petition.petitionId}/review-request`, session(author), {
          message: "O texto é legítimo.",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/api/author/petitions/${petition.petitionId}/review-request`, session(author), {
          message: "De novo.",
        })
      ).status,
    ).toBe(200);
    expect(alerts).toEqual(["reports-open count=1 oldest-days=0"]);
    const requests = (await harness.context.storage.listReports({ status: "open" })).filter((row) => row.fromAuthor);
    expect(requests.map((row) => [row.reason, row.details])).toEqual([["review", "O texto é legítimo."]]);
    expect(
      (await call("GET", `/api/author/petitions/${petition.petitionId}/moderation`, session(author))).json[
        "reviewRequests"
      ],
    ).toEqual([{ day: today(harness.context), status: "open" }]);
  });

  it("answers a stored report as stored when describing the queue for the alert fails", async () => {
    const { storage } = harness.context;
    const summarize = storage.summarizeOpenReports;
    const closeAll = async () => {
      for (const row of await storage.listReports({ status: "open" }))
        await storage.setReportStatus(row.id, "closed", today(harness.context));
    };
    await closeAll();
    // Filing looks at the queue in its own transaction; the alert's look, after the report is stored, fails.
    storage.summarizeOpenReports = async () => {
      throw new Error("database gone");
    };
    alerts.length = 0;
    try {
      await report("denunciada", "Mais uma denúncia.");
      expect(alerts).toEqual(["report-alert-failed"]);
      expect(await storage.listReports({ status: "open" })).toHaveLength(1);
      await closeAll();
      // The same for an author's request.
      const requested = await call(
        "POST",
        `/api/author/petitions/${petition.petitionId}/review-request`,
        session(author),
        {
          message: "Peço outra revisão.",
        },
      );
      expect(requested.status).toBe(200);
      expect(alerts).toEqual(["report-alert-failed", "report-alert-failed"]);
    } finally {
      storage.summarizeOpenReports = summarize;
    }
    expect(await storage.listReports({ status: "open" })).toHaveLength(1);
  });

  it("deletes closed reports after the retention period", async () => {
    const before = (await harness.context.storage.listReports({ status: "closed" })).length;
    expect(before).toBeGreaterThan(0);
    harness.clock.advanceDays(harness.context.config.retention.reportDaysAfterClose + 1);
    await schedulerTick(harness.context);
    expect(await harness.context.storage.listReports({ status: "closed" })).toEqual([]);
    expect((await harness.context.storage.listReports({ status: "open" })).length).toBe(1);
  });
});
