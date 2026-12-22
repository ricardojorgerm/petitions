// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { it, expect } from "vitest";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { EXPLORE_DEFAULTS, today, moderatePetition } from "@petitions/core";
import { randomBytes } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { createHarness, noChallenge } from "@petitions/test-helpers/integration/harness";
import { registerMember, publish, sign, retrieve, openLog } from "@petitions/test-helpers/integration/actors";
import { createApp } from "../src/app.ts";
import { buildDependencies } from "../src/dependencies.ts";
import { rateSubject } from "../src/security/rate-limit.ts";

it("keeps Explore on the published count and gates hidden/removed metadata", async () => {
  const h = await createHarness();
  try {
    const author = await registerMember(h),
      alice = await registerMember(h);
    await registerMember(h);
    await openLog(h);
    const p = await publish(h, author, { slug: "security-probe" });
    await h.closeSlot();
    const baseline = await h.context.storage.countLoggedSubmissions(p.petitionId);
    expect((await sign(h, alice, p, { fullName: "Synthetic Alice" })).ok).toBe(true);
    const listing = await h.context.storage.explorePetitions({
      ...EXPLORE_DEFAULTS,
      today: today(h.context),
      pageSize: 20,
    });
    expect(listing.rows.find((r) => r.slug === "security-probe")?.submissionCount).toBe(baseline);
    expect(await h.context.storage.countLoggedSubmissions(p.petitionId)).toBe(baseline);
    const deps = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: h.clock,
    });
    const app = createApp({ ...deps, context: h.context });
    const history = (kind: "changes" | "retrievals", etag?: string | null) =>
      app.request(`/api/petitions/${p.petitionId}/${kind}`, etag ? { headers: { "if-none-match": etag } } : {});
    // A history the requester already has is not sent again; one that grew is.
    const before = (await history("retrievals")).headers.get("etag");
    expect((await history("retrievals", before)).status).toBe(304);
    await retrieve(h, author, p);
    const grown = await history("retrievals", before);
    expect(grown.status).toBe(200);
    expect(grown.headers.get("etag")).not.toBe(before);
    const changesBefore = (await history("changes")).headers.get("etag");
    expect((await history("changes", changesBefore)).status).toBe(304);
    expect(
      (
        await moderatePetition(h.context, {
          petitionId: p.petitionId,
          action: "block",
          category: "under-review",
          policyVersion: "1",
          expectedRevision: 0,
          note: "",
          credentialId: author.credentialId,
          evidence: "{}",
          claim: noChallenge,
        })
      ).ok,
    ).toBe(true);
    expect((await history("changes", changesBefore)).status).toBe(200);
    // Moderation can take the list away at any moment: no cache keeps it past that without asking again.
    const listed = await history("retrievals");
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-cache");
    for (const [action, revision] of [
      ["unpublish", 1],
      ["remove", 2],
    ] as const) {
      const result = await moderatePetition(h.context, {
        petitionId: p.petitionId,
        action,
        category: "under-review",
        policyVersion: "1",
        expectedRevision: revision,
        note: "",
        credentialId: author.credentialId,
        evidence: "{}",
        claim: noChallenge,
      });
      expect(result.ok).toBe(true);
      expect((await app.request(`/api/petitions/${p.petitionId}/document`)).status).toBe(
        action === "remove" ? 410 : 404,
      );
      // Even for a requester holding a copy.
      expect((await history("changes", changesBefore)).status).toBe(action === "remove" ? 410 : 404);
      const response = await history("retrievals", listed.headers.get("etag"));
      expect(response.status).toBe(action === "remove" ? 410 : 404);
    }
    const changes = await h.context.storage.listPetitionChanges(p.petitionId);
    // Counterexample to the report's redacted-moderation history path.
    expect(
      changes.filter((r) => r.kind === "moderation").every((r) => typeof JSON.parse(r.content).action === "string"),
    ).toBe(true);
  } finally {
    await h.close();
  }
});
it("normalizes IPv4 aliases and does not cache nonexistent groups", async () => {
  expect(rateSubject("::ffff:c000:201")).not.toEqual(rateSubject("::ffff:cb00:7109"));
  expect(rateSubject("::ffff:c000:201")).toEqual(rateSubject("::ffff:192.0.2.1"));
  expect(rateSubject("0:0:0:0:0:FFFF:C000:0201")).toEqual({ key: "192.0.2.1" });
  // A link-local peer carries its interface: the same client on that link, never an error.
  expect(rateSubject("fe80::1%eth0")).toEqual(rateSubject("fe80::1"));
  expect(rateSubject("::ffff:192.0.2.1")).not.toEqual(rateSubject("::ffff:203.0.113.9"));
  const h = await createHarness();
  try {
    let calls = 0;
    const original = h.context.storage.listGroupLeaves;
    h.context.storage.listGroupLeaves = async (...args) => {
      calls++;
      return original(...args);
    };
    const deps = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: h.clock,
    });
    const app = createApp({ ...deps, context: h.context });
    for (let i = 0; i < 30; i++) await app.request(`/api/groups/nonexistent-${i}`);
    expect(calls).toBe(0);
  } finally {
    await h.close();
  }
});
