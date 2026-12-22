// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkRoot,
  closeEndedGenerations,
  currentEpoch,
  ensureTicketEpochs,
  issueWithdrawalEmail,
  MEMBERS_GROUP,
  migrate,
  openGroups,
  renewalStatus,
  sendDueEmails,
  today,
  type MailMessage,
  SITE_WIDE,
} from "@petitions/core";
import { blindTicket, deriveAdmissionToken, importTicketPublicKey, randomBytes } from "@petitions/crypto";
import { identityCommitment, signMigration } from "@petitions/crypto/semaphore-identity";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { runChecks } from "@petitions/test-helpers/monitor";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness, logged } from "@petitions/test-helpers/integration/harness";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { nextBatch, registerMember, type Member, renew } from "@petitions/test-helpers/integration/actors";

describe("group renewal: a new generation beside the old, moved members, then the old one closes", () => {
  let harness: TestHarness;
  let members: Member[];
  const start = (overlapDays: number, closeAtSize: number | null) => renew(harness, { overlapDays, closeAtSize });
  const move = async (member: Pick<Member, "identitySecret" | "commitment">, groupId: string) =>
    migrate(harness.context, {
      groupId,
      commitment: member.commitment,
      migration: await signMigration(member.identitySecret, groupId),
    });
  const entries = (kind: string) => logged(harness, kind);
  const latestRoot = async (groupId: string) => (await harness.context.storage.latestGroupRoot(groupId))!.root;

  beforeAll(async () => {
    harness = await createHarness({ anonymityFloor: 3 });
    await ensureTicketEpochs(harness.context);
    members = [];
    for (let index = 0; index < 4; index++) members.push(await registerMember(harness));
    await nextBatch(harness);
  });
  afterAll(() => harness.close());

  it("starts one renewal at a time, within its bounds, and logs it", async () => {
    expect(await openGroups(harness.context, MEMBERS_GROUP)).toEqual(["members"]);
    expect(await start(10, null)).toEqual({ ok: false, error: "request-invalid" });
    expect(await start(365, 2)).toEqual({ ok: false, error: "request-invalid" }); // under the floor
    const started = await start(365, 3);
    expect(started).toEqual({ ok: true, value: { groupId: "members.2", closesBy: expect.any(String) } });
    expect(await start(365, null)).toEqual({ ok: false, error: "renewal-in-progress" });
    expect(await openGroups(harness.context, MEMBERS_GROUP)).toEqual(["members.2", "members"]);
    await harness.closeSlot();
    const renewals = await entries("group-renewal");
    expect(renewals).toHaveLength(1);
    expect(renewals[0]).toMatchObject({
      family: "members",
      closing: "members",
      opened: "members.2",
      generation: 2,
      closesBy: started.ok ? started.value.closesBy : "",
      closeAtSize: 3,
    });
  });

  it("moves a member who signs the move with its identity, once, counting a day's place", async () => {
    const places = await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context));
    // Moved, with no private view: the device proves in its older generation until the move is public.
    expect(await move(members[0]!, "members.2")).toEqual({ ok: true, value: undefined });
    expect(await harness.context.storage.hasCommitment("members.2", members[0]!.commitment)).toBe(true);
    // Again: the same success, no second place.
    expect((await move(members[0]!, "members.2")).ok).toBe(true);
    expect(await harness.context.storage.budgetSpent("admission", SITE_WIDE, today(harness.context))).toBe(places + 1);

    // Someone else's signature, an identity outside the old group, the old group as target: refused.
    const forged = await migrate(harness.context, {
      groupId: "members.2",
      commitment: members[1]!.commitment,
      migration: await signMigration(members[2]!.identitySecret, "members.2"),
    });
    expect(forged).toEqual({ ok: false, error: "migration-invalid" });
    const stranger = randomBytes(32);
    expect(await move({ identitySecret: stranger, commitment: identityCommitment(stranger) }, "members.2")).toEqual({
      ok: false,
      error: "migration-invalid",
    });
    expect(await move(members[1]!, "members")).toEqual({ ok: false, error: "migration-invalid" });
  });

  it("accepts proofs against either generation while both are open; the old closes once the new one is big enough", async () => {
    await nextBatch(harness);
    // The old group's root stands; the new one is under the floor so far.
    expect((await checkRoot(harness.context, MEMBERS_GROUP, await latestRoot("members"))).ok).toBe(true);
    expect(await checkRoot(harness.context, MEMBERS_GROUP, await latestRoot("members.2"))).toEqual({
      ok: false,
      error: "root-below-floor",
    });
    expect(await closeEndedGenerations(harness.context)).toBe(0);
    await move(members[1]!, "members.2");
    await move(members[2]!, "members.2");
    // Three moved, but not yet logged: the size counts logged members only.
    expect(await closeEndedGenerations(harness.context)).toBe(0);
    await nextBatch(harness);
    expect((await checkRoot(harness.context, MEMBERS_GROUP, await latestRoot("members.2"))).ok).toBe(true);
    const oldRoot = await latestRoot("members");
    expect(await closeEndedGenerations(harness.context)).toBe(1);
    expect(await openGroups(harness.context, MEMBERS_GROUP)).toEqual(["members.2"]);
    // A closed generation's roots are unknown; its member who never moved must rejoin by email.
    expect(await checkRoot(harness.context, MEMBERS_GROUP, oldRoot)).toEqual({ ok: false, error: "root-unknown" });
    expect(await move(members[3]!, "members.2")).toEqual({ ok: false, error: "no-renewal" });
    await harness.closeSlot();
    expect(await entries("group-closed")).toEqual([
      expect.objectContaining({ groupId: "members", finalRoot: oldRoot, size: 4, lastBatch: 1, reason: "size" }),
    ]);
  });

  it("closes the older generation on its date, once the new one meets the floor", async () => {
    expect((await start(30, null)).ok).toBe(true);
    expect(await openGroups(harness.context, MEMBERS_GROUP)).toEqual(["members.3", "members.2"]);
    // What the administrator's panel is told about the old group: before its date, only the date.
    const older = async () => (await renewalStatus(harness.context))[1];
    harness.clock.advanceDays(29);
    expect(await closeEndedGenerations(harness.context)).toBe(0);
    expect(await older()).toMatchObject({ groupId: "members.2", closedOn: null, pastDate: false });
    harness.clock.advanceDays(1);
    // The date has come, but nobody could prove in the new generation yet: the old one stays.
    expect(await closeEndedGenerations(harness.context)).toBe(0);
    // The panel is told the date has passed, with the new group's logged members to set against the floor.
    expect(await older()).toMatchObject({ groupId: "members.2", closedOn: null, pastDate: true });
    expect((await renewalStatus(harness.context))[0]).toMatchObject({ groupId: "members.3", loggedMembers: 0 });
    expect((await checkRoot(harness.context, MEMBERS_GROUP, await latestRoot("members.2"))).ok).toBe(true);
    for (const member of members.slice(0, 3)) expect((await move(member, "members.3")).ok).toBe(true);
    await nextBatch(harness);
    expect(await closeEndedGenerations(harness.context)).toBe(1);
    expect(await openGroups(harness.context, MEMBERS_GROUP)).toEqual(["members.3"]);
    expect(await older()).toMatchObject({ groupId: "members.2", pastDate: false });
    await harness.closeSlot();
    expect((await entries("group-closed")).at(-1)).toMatchObject({ groupId: "members.2", reason: "date" });
  });

  it("a withdrawal by email can carry an admission, so a member whose group closed rejoins", async () => {
    await ensureTicketEpochs(harness.context);
    const epoch = (await currentEpoch(harness.context))!;
    const admissionKey = await importTicketPublicKey(epoch.keys.admission.publicKeySpki);
    const token = await deriveAdmissionToken({
      epochId: epoch.epochId,
      commitment: members[3]!.commitment,
      salt: randomBytes(32),
    });
    const { blinded } = await blindTicket(admissionKey, token);
    const pendingId = Buffer.from(randomBytes(16)).toString("base64url");
    expect(
      await issueWithdrawalEmail(harness.context, {
        email: "rejoin@example.org",
        pendingId,
        morePrivate: false,
        epochId: epoch.epochId,
        admissionBlinded: blinded,
      }),
    ).toEqual({ ok: true, value: undefined });
    const sent: MailMessage[] = [];
    harness.clock.advanceMinutes(24 * 60);
    await sendDueEmails(harness.context, { send: async (message) => void sent.push(message) });
    const fragment = sent[0]!.text.split("#")[1]!.trim().split(".");
    expect(fragment).toHaveLength(3);
    expect(fragment.slice(0, 2)).toEqual([pendingId, epoch.epochId]);
  });

  it("the monitor replays every generation the log names and checks each closed one ends at its last root", async () => {
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    const app = createApp({ ...dependencies, context: harness.context });
    const check = async (tamper?: (path: string, body: Record<string, unknown>) => void) => {
      const fetcher = (async (url: string) => {
        const response = await app.request(url);
        if (!tamper || !url.includes("/api/groups/")) return response;
        const body = (await response.json()) as Record<string, unknown>;
        tamper(new URL(url).pathname, body);
        return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const options = { site: "https://peticoes.test", fetcher, now: () => harness.clock.now() };
      const { findings } = await runChecks(options, { transparencyHead: null, submissionHeads: {} });
      return Object.fromEntries(
        findings.filter((finding) => finding.check.startsWith("members")).map((finding) => [finding.check, finding.ok]),
      );
    };
    expect(await check()).toEqual({
      "members root": true,
      "members closed": true,
      "members.2 root": true,
      "members.2 closed": true,
      "members.3 root": true,
      "members.3 capacity": true,
    });
    // A closed generation served at another root than its closing entry's: an alarm.
    const other = await check((path, body) => {
      if (path === "/api/groups/members") body["latest"] = { ...(body["latest"] as object), root: "1" };
    });
    expect(other["members closed"]).toBe(false);
  });
});

// With no floor, the date alone closes the older generation.
describe("renewal dates retain UTC days only", () => {
  it("rejects sub-day storage and keeps closure timing", async () => {
    const harness = await createHarness();
    try {
      harness.changeSettings({ anonymityFloor: 0 });
      const sql = harness.database.sql;
      const [initial] = await harness.context.storage.listGroupGenerations("members");
      expect(initial!.openedAt.toISOString()).toMatch(/T00:00:00\.000Z$/);
      expect(initial!.closedAt).toBeNull();
      await expect(sql`update groups set opened_at = '2026-10-28 12:00:00Z'`).rejects.toThrow();
      await expect(sql`update groups set closed_at = '2026-10-28 12:00:00Z'`).rejects.toThrow();
      await sql`update groups set closed_at = null`;
      harness.clock.advanceMinutes(317);
      const openedDay = today(harness.context);
      expect((await renew(harness)).ok).toBe(true);
      const [next] = await harness.context.storage.listGroupGenerations("members");
      expect(next!.openedAt.toISOString()).toBe(`${openedDay}T00:00:00.000Z`);
      harness.clock.advanceDays(29);
      expect(await closeEndedGenerations(harness.context)).toBe(0);
      harness.clock.advanceDays(1);
      expect(await closeEndedGenerations(harness.context)).toBe(1);
      const closed = (await harness.context.storage.listGroupGenerations("members")).find(
        (g) => g.groupId === "members",
      )!;
      expect(closed.closedAt!.toISOString()).toBe(`${today(harness.context)}T00:00:00.000Z`);
    } finally {
      await harness.close();
    }
  });

  it("ends the overlap when its last day ends at the site's midnight, not UTC's", async () => {
    const harness = await createHarness();
    try {
      harness.changeSettings({ timeZone: "America/Los_Angeles", anonymityFloor: 0 });
      const started = await renew(harness);
      if (!started.ok) throw new Error(started.error);
      // UTC midnight of the closing day is 16:00 the day before in Los Angeles, and 08:00 UTC its midnight.
      harness.clock.current = new Date(`${started.value.closesBy}T00:00:00Z`);
      expect(await closeEndedGenerations(harness.context)).toBe(0);
      harness.clock.current = new Date(`${started.value.closesBy}T08:00:00Z`);
      expect(today(harness.context)).toBe(started.value.closesBy);
      expect(await closeEndedGenerations(harness.context)).toBe(1);
    } finally {
      await harness.close();
    }
  });
});
