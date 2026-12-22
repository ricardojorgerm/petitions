// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureTicketEpochs,
  lifecyclePolicy,
  moderatePetition,
  nextModeration,
  NO_MODERATION,
  publishReviewedCount,
  requestLifecycleNonce,
  runExploreSnapshot,
  runGroupBatch,
  runLifecycleSchedule,
  type ModerationRequest,
} from "@petitions/core";
import { computeVersionHash, reviewedCountChallenge, toHex } from "@petitions/crypto";
import { createHarness, type TestHarness, noChallenge, logged } from "@petitions/test-helpers/integration/harness";
import {
  publish,
  registerMember,
  retrieve,
  sign,
  withdraw,
  type Member,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";
import { verifyDatabase } from "../src/archive/instance-archive.ts";

const MARKER = "Zyxwvutsrq";

describe("moderation actions and removal", () => {
  let harness: TestHarness;
  let author: Member;
  let alice: Member;

  const request = (petition: PublishedPetition, overrides: Partial<ModerationRequest>): ModerationRequest => ({
    petitionId: petition.petitionId,
    action: "unpublish",
    category: "under-review",
    policyVersion: "pt-1",
    expectedRevision: 0,
    note: "",
    credentialId: "admin-credential",
    evidence: JSON.stringify({ assertion: "verified by the administration API" }),
    claim: noChallenge,
    ...overrides,
  });
  const moderationLog = async (petitionId: string) => {
    await harness.closeSlot();
    return logged(harness, "moderation", petitionId);
  };

  /** Every text column of the schema holding the marker, as "table.column". */
  const textCopies = async () => {
    const columns = await harness.database.sql<{ table: string; column: string }[]>`
      select c.table_name as table, c.column_name as column
      from information_schema.columns c join information_schema.tables t
        on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.table_schema = ${harness.database.schema}
        and c.data_type in ('text', 'jsonb', 'tsvector', 'character varying')`;
    const found: string[] = [];
    for (const { table, column } of columns) {
      const [row] = await harness.database.sql<{ hits: number }[]>`
        select count(*)::int as hits from ${harness.database.sql(table)}
        where ${harness.database.sql(column)}::text ilike ${"%" + MARKER + "%"}`;
      if (row!.hits > 0) found.push(`${table}.${column}`);
    }
    return found.sort();
  };

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    alice = await registerMember(harness);
    await registerMember(harness);
    await ensureTicketEpochs(harness.context);
    await runGroupBatch(harness.context);
  });
  afterAll(() => harness.close());

  it("computes each action's next state, and nothing after removal", () => {
    const day = "2026-10-26";
    expect(nextModeration(NO_MODERATION, "unpublish", day)).toEqual({ ...NO_MODERATION, hidden: true, revision: 1 });
    expect(nextModeration(NO_MODERATION, "republish", day)).toBeUndefined();
    expect(nextModeration(NO_MODERATION, "unblock", day)).toBeUndefined();
    const removed = nextModeration(NO_MODERATION, "remove", day)!;
    expect(removed.removedOn).toBe(day);
    for (const action of ["unpublish", "republish", "block", "unblock", "remove"] as const)
      expect(nextModeration(removed, action, day)).toBeUndefined();
  });

  it("records each action privately, in the change history and in the public log, against the revision", async () => {
    const petition = await publish(harness, author, { slug: "acoes" });
    expect(
      (
        await moderatePetition(
          harness.context,
          request(petition, { action: "block", category: "spam", note: "Muitas cópias." }),
        )
      ).ok,
    ).toBe(true);
    // Built on the old revision: refused even though the switches would allow it.
    expect(await moderatePetition(harness.context, request(petition, { action: "unpublish" }))).toEqual({
      ok: false,
      error: "moderation-stale",
    });
    expect(
      (await moderatePetition(harness.context, request(petition, { action: "unpublish", expectedRevision: 1 }))).ok,
    ).toBe(true);
    // Republishing restores the earlier signature setting: still blocked.
    const republished = await moderatePetition(
      harness.context,
      request(petition, { action: "republish", category: null, expectedRevision: 2 }),
    );
    expect(republished).toEqual({
      ok: true,
      value: { hidden: false, signaturesBlocked: true, removedOn: null, revision: 3 },
    });
    // Nothing to change, a category where none belongs, or none where one does: refused.
    expect(
      (await moderatePetition(harness.context, request(petition, { action: "block", expectedRevision: 3 }))).ok,
    ).toBe(false);
    expect(
      await moderatePetition(
        harness.context,
        request(petition, { action: "unblock", category: "spam", expectedRevision: 3 }),
      ),
    ).toEqual({ ok: false, error: "request-invalid" });
    expect(await moderatePetition(harness.context, request(petition, { category: null, expectedRevision: 3 }))).toEqual(
      { ok: false, error: "request-invalid" },
    );

    const actions = await harness.context.storage.listModerationActions(petition.petitionId);
    expect(actions.map((row) => [row.action, row.category, row.revision, row.credentialId])).toEqual([
      ["block", "spam", 1, "admin-credential"],
      ["unpublish", "under-review", 2, "admin-credential"],
      ["republish", null, 3, "admin-credential"],
    ]);
    expect(actions[0]!.note).toBe("Muitas cópias.");
    // All three in one slot, so in hash order: compared by action.
    const entries = await moderationLog(petition.petitionId);
    const byAction = (entry: Record<string, unknown>) => String(entry["action"]);
    // Exactly these values: the public entry names no one and carries no note.
    expect(entries.sort((left, right) => byAction(left).localeCompare(byAction(right)))).toEqual([
      { action: "block", category: "spam" },
      { action: "republish", category: null },
      { action: "unpublish", category: "under-review" },
    ]);
    const history = await harness.context.storage.listPetitionChanges(petition.petitionId);
    expect(history.filter((row) => row.kind === "moderation")).toHaveLength(3);
  });

  it("logs only the author-reported delivery count", async () => {
    const petition = await publish(harness, author, { slug: "revisao" });
    const nonce = await requestLifecycleNonce(harness.context, petition.petitionId);
    const input = { count: 1 };
    const challenge = await reviewedCountChallenge(petition.petitionId, petition.versionHash, input, nonce);
    expect(
      (
        await publishReviewedCount(
          harness.context,
          petition.petitionId,
          input,
          nonce,
          harness.fakeAssertion(author.credentialId, challenge),
        )
      ).ok,
    ).toBe(true);
    await harness.closeSlot();
    const [entry] = await logged(harness, "reviewed-count", petition.petitionId);
    expect(entry).toEqual({ count: 1 });
    // Keep this petition for the removal test below.
    await moderatePetition(harness.context, request(petition, { action: "remove", category: "spam" }));
  });

  it("erases every copy of the text and the signer data, keeps the tombstone and the profile, and is one-way", async () => {
    const kept = await publish(harness, author, { slug: "mantida", title: "Outra petição" });
    const keptHash = toHex(kept.versionHash);
    const petition = await publish(harness, author, {
      slug: "a-remover",
      title: `Título ${MARKER}`,
      summary: `Resumo ${MARKER}`,
    });
    expect((await sign(harness, alice, petition, { fullName: "Alice Lopes" })).ok).toBe(true);
    expect((await withdraw(harness, alice, petition)).result.ok).toBe(true);
    await retrieve(harness, author, petition);
    await runExploreSnapshot(harness.context);
    expect(await textCopies()).not.toEqual([]);

    const removed = await moderatePetition(harness.context, request(petition, { action: "remove", category: "spam" }));
    expect(removed.ok).toBe(true);
    // Recorded in the database, with the action that decided it.
    expect(
      await harness.database.sql`select a.category, a.credential_id from removals r
        join moderation_actions a on a.petition_id = r.petition_id and a.action = 'remove'
        where r.petition_id = ${petition.petitionId}`,
    ).toEqual([{ category: "spam", credentialId: "admin-credential" }]);

    // No copy of the text anywhere (the earlier reviewed-count petition was removed too).
    expect(await textCopies()).toEqual([]);
    const row = (await harness.context.storage.getPetition(petition.petitionId))!;
    expect([row.title, row.summary, row.recipient, row.privateKeyWraps]).toEqual(["", "", "", []]);
    expect((await harness.context.storage.getPetitionVersion(petition.petitionId))!.document).toBeNull();
    const [counts] = await harness.database.sql<{ ciphertexts: number; notices: number; snapshot: number }[]>`
      select (select count(*) from submissions where petition_id = ${petition.petitionId} and (ciphertext is not null or sealed_statement is not null))::int as ciphertexts,
        (select count(*) from withdrawal_notices where petition_id = ${petition.petitionId} and sealed_statement is not null)::int as notices,
        (select count(*) from explore_snapshot where petition_id = ${petition.petitionId})::int as snapshot`;
    expect(counts).toEqual({ ciphertexts: 0, notices: 0, snapshot: 0 });
    const history = await harness.context.storage.listPetitionChanges(petition.petitionId);
    for (const change of history.filter((entry) => entry.kind !== "moderation"))
      expect(JSON.parse(change.content)).toMatchObject({ redacted: true });

    // Tombstone: id, version hash, slug (reserved), counts and the public logs stay.
    expect(row.slug).toBe("a-remover");
    expect(await harness.context.storage.slugExists("a-remover")).toBe(true);
    expect(await harness.database.countSubmissions(petition.petitionId)).toBe(2);
    expect(toHex(row.currentVersionHash)).toBe(toHex(petition.versionHash));
    // Other petitions are untouched and still verify.
    const keptVersion = (await harness.context.storage.getPetitionVersion(kept.petitionId))!;
    expect(toHex(await computeVersionHash(JSON.parse(keptVersion.document!)))).toBe(keptHash);

    // One-way, enforced by the database.
    const sql = harness.database.sql;
    await expect(
      sql`update petition_versions set document = '{}' where petition_id = ${petition.petitionId}`,
    ).rejects.toThrow(/immutable/);
    await expect(
      sql`update petition_versions set document = null where petition_id = ${kept.petitionId}`,
    ).rejects.toThrow(/immutable/);
    await expect(sql`update petitions set title = 'De volta' where id = ${petition.petitionId}`).rejects.toThrow(
      /immutable/,
    );
    await expect(
      sql`update petitions set title = '', summary = '', recipient = '' where id = ${kept.petitionId}`,
    ).rejects.toThrow(/immutable/);
    await expect(sql`update petitions set removed_on = null where id = ${petition.petitionId}`).rejects.toThrow(
      /one-way/,
    );
    await expect(sql`delete from removals where petition_id = ${petition.petitionId}`).rejects.toThrow(/one-way/);
    await expect(
      sql`update removals set day = '2020-01-01' where petition_id = ${petition.petitionId}`,
    ).rejects.toThrow(/one-way/);
    expect(
      (
        await moderatePetition(
          harness.context,
          request(petition, { action: "republish", category: null, expectedRevision: row.moderation.revision }),
        )
      ).ok,
    ).toBe(false);
  });

  it("leaves a removed petition alone past its closing day, so the instance still verifies", async () => {
    const petition = await publish(harness, author, { slug: "removida-e-vencida", closesInDays: 1 });
    expect(
      (await moderatePetition(harness.context, request(petition, { action: "remove", category: "spam" }))).ok,
    ).toBe(true);
    const history = await harness.context.storage.listPetitionChanges(petition.petitionId);
    const policy = lifecyclePolicy(harness.context.config);
    for (const days of [2, policy.autoArchiveAfterCloseDays, policy.purgeAfterArchiveDays]) {
      harness.clock.advanceDays(days);
      await runLifecycleSchedule(harness.context);
    }
    expect(await harness.context.storage.listPetitionChanges(petition.petitionId)).toEqual(history);
    expect((await harness.context.storage.getPetition(petition.petitionId))!.state).toBe("open");
    // The harness signs no real publication assertions, so only the removal's own check is asked about.
    const findings = await verifyDatabase(harness.database.sql);
    expect(findings.filter((finding) => finding.startsWith("removal:"))).toEqual([]);
  });
});
