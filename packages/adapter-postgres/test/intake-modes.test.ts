// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The two intakes answer alike: on a single database (the direct intake, into main at once) and with split
 * scratch storage (publication imports later), an exact retry of a signature, a withdrawal, an admission and
 * a migration gets the answer its first request got, and a different request over the same spend is refused.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admit,
  currentEpoch,
  directIntake,
  migrate,
  schedulerTick,
  submitWithdrawal,
  today,
  type AdmissionRequest,
  type AnonymousIntake,
  type IntakeOperation,
  SITE_WIDE,
} from "@petitions/core";
import {
  blindTicket,
  bytesEqual,
  deriveAdmissionToken,
  finalizeTicket,
  importTicketPublicKey,
  randomBytes,
  sha256,
} from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { groupRoot, identityCommitment, signMigration } from "@petitions/crypto/semaphore-identity";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  prepareSignature,
  prepareSignatureOf,
  proveWithdrawal,
  publish,
  registerMember,
  removePetition,
  retrieve,
  submitBody,
  withdraw,
  type Member,
  type PublishedPetition,
  renew,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { hasScratchJournals, leaseScratchJournal, splitPublication } from "@petitions/test-helpers/integration/scratch";
import { createSplitPublication, type SplitPublication } from "../src/publication.ts";

/** An admission for `commitment`, signed with the current epoch's admission key as the email step would. */
async function admission(h: TestHarness, commitment: string): Promise<AdmissionRequest> {
  const epoch = (await currentEpoch(h.context))!;
  const salt = randomBytes(32);
  const token = await deriveAdmissionToken({ epochId: epoch.epochId, commitment, salt });
  const publicKey = await importTicketPublicKey(epoch.keys.admission.publicKeySpki);
  const blinded = await blindTicket(publicKey, token);
  const privateKey = await h.context.secretBox.open(
    epoch.keys.admission.privateKeySealed!,
    `admission-key:${epoch.epochId}`,
  );
  const signature = await finalizeTicket(publicKey, token, blinded, await blindSignTicket(privateKey, blinded.blinded));
  return { commitment, ticket: { epochId: epoch.epochId, salt, randomizer: blinded.randomizer, signature } };
}

describe.each([
  { mode: "single database", split: false },
  { mode: "split scratch", split: true },
])("$mode intake", ({ split: usesScratch }) => {
  const skip = usesScratch && !hasScratchJournals;
  let h: TestHarness;
  let members: Member[];
  let petition: PublishedPetition;
  let journal: Awaited<ReturnType<typeof leaseScratchJournal>> | undefined;
  let split: SplitPublication | undefined;

  /** Past the current slot and, with scratch, through its publication: what main then shows. */
  const settle = async () => {
    await h.closeSlot();
    if (split) await split.publish(h.context);
  };

  beforeAll(async () => {
    if (skip) return;
    h = await createHarness();
    members = [];
    for (let index = 0; index < 4; index++) members.push(await registerMember(h));
    await openLog(h);
    petition = await publish(h, members[0]!, { slug: `intake-modes-${usesScratch ? "split" : "single"}` });
    await h.closeSlot();
    if (usesScratch) {
      journal = await leaseScratchJournal();
      split = await createSplitPublication({ main: h.database.sql, context: h.context, journal: journal.url });
      await split.publish(h.context);
      h.context.intake = split.intake;
    }
  }, 60_000);
  afterAll(async () => {
    if (skip) return;
    await split?.node.close();
    await journal?.release();
    await h.close();
  });

  it.skipIf(skip)("answers an exact retry of a signature as accepted, and counts it once", async () => {
    const before = await h.database.countSubmissions(petition.petitionId);
    const { body } = await prepareSignature(h, members[1]!, petition, { fullName: "Ana Retry" });
    expect(await submitBody(h, body)).toEqual({ ok: true, value: undefined });
    expect(await submitBody(h, body)).toEqual({ ok: true, value: undefined });
    await settle();
    expect(await submitBody(h, body)).toEqual({ ok: true, value: undefined });
    expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
  });

  it.skipIf(skip)("logs and counts a record signed again with another ticket, and publishes after it", async () => {
    const { storage } = h.context;
    const received = await h.database.countSubmissions(petition.petitionId);
    const logged = await storage.countLoggedSubmissions(petition.petitionId);
    const shardOf = async (token: Uint8Array) => (await sha256(token))[0]! >>> 4;
    const first = await prepareSignature(h, members[1]!, petition, { fullName: "Ana Repetida" });
    const shard = await shardOf(first.ticket.token);
    // On another scratch shard: the two meet only in main.
    const repeat = await prepareSignatureOf(
      h,
      members[1]!,
      petition,
      first.sealed,
      undefined,
      async (token) => (await shardOf(token)) !== shard,
    );
    expect(await submitBody(h, first.body)).toEqual({ ok: true, value: undefined });
    expect(await submitBody(h, repeat.body)).toEqual({ ok: true, value: undefined });
    await settle();
    expect(await h.database.countSubmissions(petition.petitionId)).toBe(received + 2);
    const entries = await storage.listSubmissionsLog(petition.petitionId, logged, 10);
    expect(entries.map((entry) => entry.ciphertextHash)).toEqual(Array(2).fill(first.sealed.ciphertextHash));
    const { submissions } = await retrieve(h, members[0]!, petition);
    expect(submissions.filter((row) => bytesEqual(row.ciphertext, first.sealed.ciphertext))).toHaveLength(2);
    // A copy in a slot still open waits for its own entry, though the log shows its record.
    const later = await prepareSignatureOf(h, members[1]!, petition, first.sealed);
    expect(await submitBody(h, later.body)).toEqual({ ok: true, value: undefined });
    expect(await storage.stampExport(petition.petitionId, 2, h.clock.now())).toMatchObject({ submissions: 0 });
    await settle();
    expect(await storage.countLoggedSubmissions(petition.petitionId)).toBe(logged + 3);
  });

  it.skipIf(skip)(
    "answers an exact retry of a withdrawal as accepted, and refuses a new proof over its challenge",
    async () => {
      const first = await withdraw(h, members[1]!, petition);
      expect(first.result).toEqual({ ok: true, value: undefined });
      const retry = { petitionId: petition.petitionId, challenge: first.challenge, proof: first.proof };
      expect(await submitWithdrawal(h.context, retry)).toEqual({ ok: true, value: undefined });
      const another = await proveWithdrawal(h, members[1]!, petition, first.challenge);
      expect(await submitWithdrawal(h.context, { ...retry, proof: another })).toEqual({
        ok: false,
        error: "challenge-invalid",
      });
      await settle();
      expect(await submitWithdrawal(h.context, retry)).toEqual({ ok: true, value: undefined });
      expect(await h.context.storage.countWithdrawalNotices(petition.petitionId, h.clock.now())).toBe(1);
    },
  );

  it.skipIf(skip)(
    "answers an exact retry of an admission with the same view from the logged members, and refuses its token for another commitment",
    async () => {
      const first = await admission(h, identityCommitment(randomBytes(32)));
      const answered = await admit(h.context, first);
      expect(answered.ok && answered.value).toMatchObject({ groupId: "members", added: [first.commitment] });
      expect(await admit(h.context, first)).toEqual(answered);
      expect(await admit(h.context, { ...first, commitment: identityCommitment(randomBytes(32)) })).toEqual({
        ok: false,
        error: "admission-invalid",
      });
      // The first newcomer's slot closes but is not logged yet: the next newcomer's view still starts from the
      // logged members, through both newcomers.
      h.clock.advanceMinutes(h.context.settings().slotMinutes);
      const logged = (await h.context.storage.lastLoggedGroupRoot("members"))!.size;
      const second = await admission(h, identityCommitment(randomBytes(32)));
      const view = await admit(h.context, second);
      expect(view).toEqual({
        ok: true,
        value: expect.objectContaining({ from: logged, added: [first.commitment, second.commitment] }),
      });
      expect(await admit(h.context, second)).toEqual(view);
      await settle();
      expect(await h.context.storage.hasCommitment("members", second.commitment)).toBe(true);
      // Public now: the same success, with nothing private left to give.
      expect(await admit(h.context, second)).toEqual({ ok: true, value: undefined });
    },
  );

  it.skipIf(skip)(
    "admits each newcomer, and its retry, on the tree the change before kept: no admission reads every leaf",
    async () => {
      const reads = { leaves: 0, full: 0 };
      const storage = h.context.storage;
      const original = storage.transaction;
      storage.transaction = (work) =>
        original((transaction) =>
          work({
            ...transaction,
            listGroupLeaves: async (groupId) => {
              reads.leaves++;
              return transaction.listGroupLeaves(groupId);
            },
            listCommitmentBatches: async (groupId, afterBatch, throughBatch) => {
              if (afterBatch === 0) reads.full++;
              return transaction.listCommitmentBatches(groupId, afterBatch, throughBatch);
            },
          }),
        );
      try {
        // The first may find no tree kept for this database's group, and read its leaves once.
        expect((await admit(h.context, await admission(h, identityCommitment(randomBytes(32))))).ok).toBe(true);
        Object.assign(reads, { leaves: 0, full: 0 });
        for (let index = 0; index < 3; index++) {
          const request = await admission(h, identityCommitment(randomBytes(32)));
          const answered = await admit(h.context, request);
          expect(answered.ok).toBe(true);
          expect(await admit(h.context, request)).toEqual(answered);
          // With scratch, publication moves the reservations into main between two newcomers.
          if (index === 1) await settle();
        }
        expect(reads).toEqual({ leaves: 0, full: 0 });
      } finally {
        storage.transaction = original;
      }
      await settle();
      // The roots main stores are the full rebuild's.
      const leaves = (await storage.listGroupLeaves("members")).map((leaf) => leaf.commitment);
      expect(await storage.latestGroupRoot("members")).toMatchObject({ root: groupRoot(leaves), size: leaves.length });
    },
  );

  it.skipIf(skip)("answers an exact retry of a migration the same, taking one of the day's places", async () => {
    expect((await renew(h)).ok).toBe(true);
    const member = members[2]!;
    const move = async () =>
      migrate(h.context, {
        groupId: "members.2",
        commitment: member.commitment,
        migration: await signMigration(member.identitySecret, "members.2"),
      });
    const places = await h.context.storage.budgetSpent("admission", SITE_WIDE, today(h.context));
    expect(await move()).toEqual({ ok: true, value: undefined });
    expect(await move()).toEqual({ ok: true, value: undefined });
    expect(await h.context.storage.budgetSpent("admission", SITE_WIDE, today(h.context))).toBe(places + 1);
    await settle();
    expect(await h.context.storage.hasCommitment("members.2", member.commitment)).toBe(true);
    expect(await move()).toEqual({ ok: true, value: undefined });
  });
});

describe("single database intake", () => {
  let h: TestHarness;
  let members: Member[];
  let petition: PublishedPetition;

  beforeAll(async () => {
    h = await createHarness();
    members = [];
    for (let index = 0; index < 4; index++) members.push(await registerMember(h));
    await openLog(h);
    petition = await publish(h, members[0]!, { slug: "intake-direct" });
    await h.closeSlot();
  }, 60_000);
  afterAll(() => h.close());

  it("logs a signature no earlier than the slot of the root it proves, as publication would", async () => {
    const secret = randomBytes(32);
    const newcomer = { ...members[1]!, identitySecret: secret, commitment: identityCommitment(secret) };
    expect((await admit(h.context, await admission(h, newcomer.commitment))).ok).toBe(true);
    const root = (await h.context.storage.latestGroupRoot("members"))!;
    const leaves = (await h.context.storage.listGroupLeaves("members")).map((leaf) => leaf.commitment);
    const { body } = await prepareSignature(h, newcomer, petition, { fullName: "Rui Novo" }, leaves);
    // This process's clock is a slot behind the one that made the root.
    const slotMs = h.context.settings().slotMinutes * 60_000;
    const lagging = {
      ...h,
      context: { ...h.context, clock: { now: () => new Date(h.clock.now().getTime() - slotMs) } },
    };
    expect(await submitBody(lagging, body)).toEqual({ ok: true, value: undefined });
    const queued = await h.database.sql<{ slotNo: number }[]>`
      select slot_no from submissions_log_queue where petition_id = ${petition.petitionId}`;
    expect(queued.map((row) => row.slotNo)).toEqual([root.slotNo]);
  });

  it("keeps an operation's receipt for the retry window, then the scheduler forgets it", async () => {
    const first = await withdraw(h, members[2]!, petition);
    expect(first.result).toEqual({ ok: true, value: undefined });
    const receipts = () => h.database.sql`select id from intake_operations where id like 'withdrawal:%'`;
    expect(await receipts()).toHaveLength(1);
    h.clock.advanceDays(2);
    await schedulerTick(h.context);
    expect(await receipts()).toHaveLength(1);
    h.clock.advanceDays(7);
    await schedulerTick(h.context);
    expect(await receipts()).toEqual([]);
  });

  it("answers an exact retry before and after a removal from the receipt, adding nothing", async () => {
    const target = await publish(h, members[0]!, { slug: "retried-around-removal" });
    await h.closeSlot();
    const sig = await prepareSignature(h, members[1]!, target, { fullName: "Synthetic Alice" });
    expect((await submitBody(h, sig.body)).ok).toBe(true);
    const rows = await h.database.countSubmissions(target.petitionId);
    expect((await submitBody(h, sig.body)).ok).toBe(true);
    expect(await h.database.countSubmissions(target.petitionId)).toBe(rows);
    expect((await removePetition(h, target, members[0]!)).ok).toBe(true);
    expect((await submitBody(h, sig.body)).ok).toBe(true);
    expect(await h.database.countSubmissions(target.petitionId)).toBe(rows);
    const [left] = await h.database.sql`select count(*)::int as signatures from submissions
      where petition_id = ${target.petitionId} and (ciphertext is not null or sealed_statement is not null)`;
    expect(left).toEqual({ signatures: 0 });
  });
});

async function suppressedOnImport(
  h: TestHarness,
  path: {
    hold(): Promise<void>;
    import(petitions: { removed: PublishedPetition; kept: PublishedPetition }): Promise<string[]>;
  },
): Promise<void> {
  const main = h.database.sql;
  const author = await registerMember(h);
  const alice = await registerMember(h);
  const bob = await registerMember(h);
  await openLog(h);
  const removed = await publish(h, author, { slug: "removed-before-import" });
  const kept = await publish(h, author, { slug: "kept-in-same-import" });
  await h.closeSlot();
  await path.hold();
  const keptBefore = await h.database.countSubmissions(kept.petitionId);

  const signature = await prepareSignature(h, alice, removed, { fullName: "Synthetic Alice" });
  expect((await submitBody(h, signature.body)).ok).toBe(true);
  expect((await withdraw(h, bob, removed)).result.ok).toBe(true);
  const unaffected = await prepareSignature(h, bob, kept, { fullName: "Synthetic Bob" });
  expect((await submitBody(h, unaffected.body)).ok).toBe(true);
  expect((await removePetition(h, removed, author)).ok).toBe(true);
  const removedRows = await h.database.countSubmissions(removed.petitionId);

  const ids = await path.import({ removed, kept });
  const outcomes = await main<{ id: string; outcome: string }[]>`select id, outcome from intake_operations
    where id in ${main(ids)}`;
  expect(Object.fromEntries(outcomes.map((row) => [row.id, row.outcome]))).toEqual({
    [ids[0]!]: "suppressed",
    [ids[1]!]: "suppressed",
    [ids[2]!]: "published",
  });
  const [left] = await main`select
    (select count(*)::int from submissions where petition_id = ${removed.petitionId}
      and (ciphertext is not null or sealed_statement is not null)) as signatures,
    (select count(*)::int from withdrawal_notices where petition_id = ${removed.petitionId}) as notices`;
  expect(left).toEqual({ signatures: 0, notices: 0 });
  expect(await h.database.countSubmissions(removed.petitionId)).toBe(removedRows);
  expect(await h.database.countSubmissions(kept.petitionId)).toBe(keptBefore + 1);
  expect((await submitBody(h, signature.body)).ok).toBe(true);
}

describe("suppression on removal before import", () => {
  it("suppresses a signature and notice whose petition was removed before direct intake imports them", async () => {
    const h = await createHarness();
    const held: IntakeOperation[] = [];
    const accept = (op: IntakeOperation) =>
      h.context.storage.transaction(async (transaction) => {
        await transaction.lockAnonymousIntakeShared();
        if (op.kind === "submission" || op.kind === "withdrawal")
          await transaction.lockPetition(op.row.petitionId, "share");
        return directIntake.accept(op, transaction);
      });
    try {
      await suppressedOnImport(h, {
        hold: async () => {
          const holding: AnonymousIntake = { ...directIntake, accept: async (op) => (held.push(op), "accepted") };
          h.context.intake = holding;
        },
        import: async () => {
          h.context.intake = directIntake;
          expect(held.map((op) => op.kind)).toEqual(["submission", "withdrawal", "submission"]);
          for (const op of held) expect(await accept(op)).toBe("accepted");
          const suppressed = held[0] as Extract<IntakeOperation, { kind: "submission" }>;
          expect(await h.context.storage.isTicketSpent(suppressed.ticketHash)).toBe(true);
          for (const op of held) expect(await accept(op)).toBe("duplicate");
          return held.map((op) => op.id);
        },
      });
    } finally {
      await h.close();
    }
  });

  it.skipIf(!hasScratchJournals)(
    "marks work on a removed petition suppressed in split publication, and publishes the rest",
    async () => {
      const h = await createHarness();
      try {
        const split = await splitPublication({ main: h.database.sql, context: h.context });
        await suppressedOnImport(h, {
          hold: async () => {
            await split.publish(h.context);
            h.context.intake = split.intake;
          },
          import: async ({ removed, kept }) => {
            h.clock.advanceMinutes(15);
            const operations = (await split.intake.seal(h.clock.now(), h.context.storage)).flatMap(
              (batch) => batch.operations,
            );
            const idOf = (match: (op: IntakeOperation) => boolean) => operations.find(match)!.id;
            const ids = [
              idOf((op) => op.kind === "submission" && op.row.petitionId === removed.petitionId),
              idOf((op) => op.kind === "withdrawal"),
              idOf((op) => op.kind === "submission" && op.row.petitionId === kept.petitionId),
            ];
            await split.publish(h.context);
            return ids;
          },
        });
      } finally {
        await h.close();
      }
    },
    60_000,
  );
});
