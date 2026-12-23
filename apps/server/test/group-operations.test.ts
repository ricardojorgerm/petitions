// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyGroupChanges,
  checkRoot,
  MEMBERS_GROUP,
  privateGroupView,
  readTransparency,
  runGroupBatch,
} from "@petitions/core";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { randomBytes } from "@petitions/crypto";
import { groupRoot } from "@petitions/crypto/semaphore-identity";
import { checkGroupLog } from "@petitions/monitor";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { registerMember } from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { groupLeafReader } from "../src/routes/api/groups.ts";
import { verifyDatabase } from "../src/archive/instance-archive.ts";

interface GroupResponse {
  latest: { batchNo: number; root: string; slot: number; slotMinutes: number } | null;
  commitments: string[];
  slotMinutes: number;
}
interface Operation {
  batchNo: number;
  added: string[];
  root: string;
  size: number;
  slot: number;
}

describe("group changes: a root at once, public and logged per closed slot, replayable", () => {
  let harness: TestHarness;
  let app: ReturnType<typeof createApp>;
  let freshApp: () => typeof app;
  const slotMinutes = () => harness.context.settings().slotMinutes;
  const json = async <T>(path: string) => (await (await app.request(path)).json()) as T;
  const payloads = async () =>
    (await harness.context.storage.listTransparency(0, 1000)).map((row) => readTransparency(row)!);
  const slotEntries = async () => (await payloads()).filter((entry) => entry.kind === "group-roots");
  const replay = async () => {
    const group = await json<GroupResponse>("/api/groups/members");
    const operations = (await json<{ entries: Operation[] }>("/api/groups/members/operations?page=0")).entries;
    return checkGroupLog(
      operations,
      await payloads(),
      group.latest!,
      group.slotMinutes,
      harness.clock.now(),
      "members",
      {},
    );
  };

  beforeAll(async () => {
    harness = await createHarness();
    const dependencies = await buildDependencies({
      config: harness.context.config,
      region: portugal,
      storage: harness.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: harness.clock,
    });
    freshApp = () => createApp({ ...dependencies, context: harness.context });
    app = freshApp();
  });
  afterAll(() => harness.close());

  it("each change is its own root at once, private until its slot closes; then public and logged together", async () => {
    harness.clock.advanceMinutes(slotMinutes() - ((harness.clock.now().getTime() / 60_000) % slotMinutes()));
    const first = await registerMember(harness);
    const [firstRoot] = await runGroupBatch(harness.context);
    const second = await registerMember(harness);
    const [secondRoot] = await runGroupBatch(harness.context);
    expect(secondRoot!.batchNo).toBe(firstRoot!.batchNo + 1);
    // Arrival order, and the slot number instead of a time.
    expect(secondRoot!.root).toBe(groupRoot([first.commitment, second.commitment]));
    expect(secondRoot!.slotNo).toBe(firstRoot!.slotNo);
    // The slot is open: nothing public yet, nothing logged; the newcomer's own answer is enough to prove.
    expect((await json<GroupResponse>("/api/groups/members")).latest).toBeNull();
    expect((await json<{ entries: Operation[] }>("/api/groups/members/operations?page=0")).entries).toEqual([]);
    expect(await slotEntries()).toEqual([]);
    expect(await privateGroupView(harness.context, second.commitment)).toEqual({
      groupId: "members",
      from: 0,
      added: [first.commitment, second.commitment],
      batchNo: secondRoot!.batchNo,
      root: secondRoot!.root,
    });

    harness.clock.advanceMinutes(slotMinutes());
    expect(await runGroupBatch(harness.context)).toEqual([]);
    const [entry] = await slotEntries();
    expect(entry!.data).toMatchObject({
      groupId: MEMBERS_GROUP,
      slot: firstRoot!.slotNo,
      slotMinutes: slotMinutes(),
      firstBatch: firstRoot!.batchNo,
      lastBatch: secondRoot!.batchNo,
      previousRoot: "0",
      finalRoot: secondRoot!.root,
      size: 2,
    });
    expect(entry!.data).not.toHaveProperty("slotStart");
    const group = await json<GroupResponse>("/api/groups/members");
    expect(group.latest).toMatchObject({ root: secondRoot!.root, slot: secondRoot!.slotNo });
    const operations = (await json<{ entries: Operation[] }>("/api/groups/members/operations?page=0")).entries;
    expect(operations.map((operation) => operation.slot)).toEqual([firstRoot!.slotNo, firstRoot!.slotNo]);
    expect(Object.keys(operations[0]!).sort()).toEqual(["added", "batchNo", "root", "size", "slot"]);
    // Public now, so the answer has nothing private left to give.
    expect(await privateGroupView(harness.context, second.commitment)).toBeUndefined();
    expect(await replay()).toEqual([true, expect.stringContaining("latest root logged")]);
    // A second run logs nothing new.
    await runGroupBatch(harness.context);
    expect(await slotEntries()).toHaveLength(1);
  });

  it("an identity takes one leaf for good; the served members extend the logged prefix", async () => {
    const before = await json<GroupResponse>("/api/groups/members");
    const member = await registerMember(harness);
    await applyGroupChanges(harness.context);
    // Queued again (a second admission of the same identity): no second leaf, no new root.
    await harness.context.storage.insertCommitment({ groupId: MEMBERS_GROUP, commitment: member.commitment });
    expect(await applyGroupChanges(harness.context)).toBeUndefined();
    // The slot closes before the scheduler logs it: served, not yet logged.
    harness.clock.advanceMinutes(slotMinutes());
    const group = await json<GroupResponse>("/api/groups/members");
    expect(group.commitments.filter((commitment) => commitment === member.commitment)).toHaveLength(1);
    expect(group.commitments.at(-1)).toBe(member.commitment);
    expect(group.commitments.slice(0, before.commitments.length)).toEqual(before.commitments);

    await runGroupBatch(harness.context);
    expect(await replay()).toEqual([true, expect.stringContaining("latest root logged")]);
  });

  it("the monitor catches a served change that does not replay, and a change left unlogged past its slot", async () => {
    const group = await json<GroupResponse>("/api/groups/members");
    const operations = (await json<{ entries: Operation[] }>("/api/groups/members/operations?page=0")).entries;
    const forged = operations.map((operation, index) =>
      index === 0 ? { ...operation, added: [String(BigInt(operation.added[0]!) + 1n)] } : operation,
    );
    expect(
      (
        await checkGroupLog(forged, await payloads(), group.latest!, slotMinutes(), harness.clock.now(), "members", {})
      )[0],
    ).toBe(false);

    await registerMember(harness);
    await applyGroupChanges(harness.context);
    harness.clock.advanceMinutes(3 * slotMinutes());
    expect(await replay()).toEqual([false, expect.stringContaining("past its slot")]);
    await runGroupBatch(harness.context);
    expect((await replay())[0]).toBe(true);
  });

  it("serves the operations in fixed pages: a full one for good, the last until the next tick", async () => {
    const first = await app.request("/api/groups/members/operations?page=0");
    const page = (await first.json()) as { page: number; entries: Operation[]; next: number | null };
    expect(page.entries.map((operation) => operation.batchNo)).toEqual(page.entries.map((_, index) => index + 1));
    expect(page).toMatchObject({ page: 0, next: null });
    // Not full: it changes when a slot closes, so it is kept only until then.
    const maxAge = Number(/max-age=(\d+)/.exec(first.headers.get("cache-control") ?? "")![1]);
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(slotMinutes() * 60);
    expect((await json<{ entries: Operation[] }>("/api/groups/members/operations?page=1")).entries).toEqual([]);
    expect((await app.request("/api/groups/members/operations?page=x")).status).toBe(400);
    expect((await app.request("/api/groups/members/operations?page=0")).status).toBe(200);
  });
  it("answers a copy of the members it already has without sending them again, until a new root", async () => {
    const first = await app.request("/api/groups/members");
    const etag = first.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const again = await app.request("/api/groups/members", { headers: { "if-none-match": etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("cache-control")).toBe(first.headers.get("cache-control"));
    await registerMember(harness);
    await applyGroupChanges(harness.context);
    harness.clock.advanceMinutes(slotMinutes());
    const changed = await app.request("/api/groups/members", { headers: { "if-none-match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });
  it("logs the slots in order when their length changes, so the monitor and the archive still replay them", async () => {
    const window = 30;
    // Into a window where a 15- and a 30-minute slot start together, five minutes in.
    harness.clock.advanceMinutes(window - ((harness.clock.now().getTime() / 60_000) % window) + 5);
    const change = async (slotMinutes: number) => {
      harness.changeSettings({ slotMinutes });
      await registerMember(harness);
      await applyGroupChanges(harness.context);
    };
    await change(15);
    harness.clock.advanceMinutes(11);
    // Longer, from the same start: it ends later, so its entry comes after the shorter one's.
    await change(30);
    harness.clock.advanceMinutes(30);
    // A shorter slot, then a longer one ending with it: the later change stays in the shorter slot.
    await change(15);
    await change(30);
    // One late run logs all three slots together.
    harness.clock.advanceMinutes(15);
    await runGroupBatch(harness.context);
    expect(await replay()).toEqual([true, expect.stringContaining("latest root logged")]);
    const findings = await verifyDatabase(harness.database.sql);
    expect(findings.filter((finding) => finding.startsWith("groupChange:"))).toEqual([]);
    harness.changeSettings({ slotMinutes: 15 });
  });
  it("serves the members at its root without a later change logged before its slot closed", async () => {
    // A root logged after the response read its batch: here, logged before its slot closed.
    await registerMember(harness);
    await applyGroupChanges(harness.context);
    const newest = await harness.context.storage.latestGroupRoot(MEMBERS_GROUP);
    await harness.context.storage.markGroupRootsLogged(MEMBERS_GROUP, newest!.batchNo);
    // A server that has not read this root before: its members leave out the later change.
    const group = (await (await freshApp().request("/api/groups/members")).json()) as GroupResponse;
    expect(group.latest!.batchNo).toBeLessThan(newest!.batchNo);
    expect(groupRoot(group.commitments)).toBe(group.latest!.root);
  });
});

describe("the server counts the anonymity floor as the browser does", () => {
  it("counts only logged members present at the root: a newcomer's root waits until its slot is logged", async () => {
    const harness = await createHarness({ anonymityFloor: 3 });
    try {
      await registerMember(harness);
      await registerMember(harness);
      await runGroupBatch(harness.context);
      await harness.closeSlot();
      await registerMember(harness);
      const [root] = await runGroupBatch(harness.context);
      // Three members at this root, but only two of them logged: below the floor, as the browser counts it.
      expect(root!.size).toBe(3);
      expect(await checkRoot(harness.context, MEMBERS_GROUP, root!.root)).toEqual({
        ok: false,
        error: "root-below-floor",
      });
      await harness.closeSlot();
      expect(await checkRoot(harness.context, MEMBERS_GROUP, root!.root)).toMatchObject({ ok: true });
    } finally {
      await harness.close();
    }
  });

  it("reads a group's members once per root, however large the group", async () => {
    let reads = 0;
    const leaves = Array.from({ length: 150_000 }, (_, index) => ({
      commitment: (10n ** 76n + BigInt(index)).toString(),
      batchNo: 1,
    }));
    const read = groupLeafReader({
      storage: {
        listGroupLeaves: async () => {
          reads++;
          return leaves;
        },
      },
    } as unknown as Parameters<typeof groupLeafReader>[0]);
    await read("members", 1);
    await read("members", 1);
    expect(reads).toBe(1);
  });
});
