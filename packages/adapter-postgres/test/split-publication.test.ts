// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import {
  registerMember,
  publish,
  prepareSignature,
  submitBody,
  withdraw,
  renew,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import {
  admit,
  changePetitionUpdate,
  requestPetitionUpdateNonce,
  currentEpoch,
  closeEndedGenerations,
  submitWithdrawal,
} from "@petitions/core";

import { buildDependencies } from "../../../apps/server/src/dependencies.ts";
import { createApp } from "../../../apps/server/src/app.ts";
import { portugal } from "../../../regions/pt/src/index.ts";
import {
  randomBytes,
  lifecycleChallenge,
  blindTicket,
  deriveAdmissionToken,
  finalizeTicket,
  importTicketPublicKey,
} from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { groupRoot, identityCommitment } from "@petitions/crypto/semaphore-identity";
import {
  hangJournal,
  hasScratchJournals,
  relayedJournal,
  scratchJournal,
  splitPublication,
} from "@petitions/test-helpers/integration/scratch";

it.skipIf(!hasScratchJournals)(
  "distinguishes a retryable cleanup error from a stopped journal in the alert",
  async () => {
    const h = await createHarness();
    const journal = await relayedJournal();
    const alerts: string[] = [];
    try {
      const { node } = await splitPublication({
        main: h.database.sql,
        context: h.context,
        journal: journal.url,
        alert: (line) => alerts.push(line),
      });
      const error = new Error("NOPERM BGREWRITEAOF\nvalkey://node:secret@journal:6379");
      vi.spyOn(node.shards, "forget").mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      await node.reconcile();
      await node.reconcile();
      expect(node.serves()).toBe(true);
      expect(alerts).toEqual([
        "scratch-compaction-delayed journal cleanup will be retried (Error: NOPERM BGREWRITEAOF valkey://***@journal:6379)",
      ]);
      await node.reconcile();
      expect(alerts.at(-1)).toBe("scratch-compaction-delayed-cleared");

      // A disconnected journal fails even a cleanup with nothing to delete. Keep its original cause.
      await journal.kill();
      await expect.poll(() => node.serves()).toBe(false);
      await node.reconcile();
      await node.reconcile();
      expect(alerts).toHaveLength(3);
      expect(alerts.at(-1)).toMatch(/scratch-compaction-delayed .*restart required .*connection (ended|is closed)/i);
    } finally {
      await h.close();
    }
  },
);

it.skipIf(!hasScratchJournals)("never marks its node as leaving once another process runs it", async () => {
  const h = await createHarness();
  const main = h.database.sql;
  try {
    const options = { main, context: h.context, journal: await scratchJournal() };
    const old = await splitPublication(options);
    await main`update scratch_nodes set seen = now() - interval '1 minute'`;
    await splitPublication(options);

    expect(await old.node.leave()).toBe("left");
    expect(await main`select draining from scratch_nodes`).toEqual([{ draining: false }]);
  } finally {
    await h.close();
  }
});

it.skipIf(!hasScratchJournals)(
  "bounds optional provisional cutoffs and completes one without waiting for the next slot",
  async () => {
    const h = await createHarness({ intake: { maxDeferredSlots: 2 } });
    const main = h.database.sql;
    try {
      const author = await registerMember(h);
      const signer = await registerMember(h);
      await registerMember(h);
      await h.closeSlot();
      const petition = await publish(h, author, { slug: "provisional-cutoff" });
      await h.closeSlot();
      const split = await splitPublication({ main, context: h.context });
      await split.publish(h.context);
      h.context.intake = split.intake;
      const deps = await buildDependencies({
        config: h.context.config,
        region: portugal,
        storage: h.context.storage,
        serverSecret: randomBytes(32),
        mailer: { send: async () => undefined },
        clock: h.clock,
      });
      deps.publicContext = { ...h.context, storage: split.publicStorage, clock: split.publicClock };
      deps.readPublicSnapshot = split.readSnapshot;
      deps.provisionalCounts = split.provisionalCounts;
      deps.completeThrough = split.completeThrough;
      const app = createApp(deps);
      const before = await h.database.countSubmissions(petition.petitionId);
      const floor = split.publicClock.now();
      const minutes = h.context.settings().slotMinutes;
      const signed = await prepareSignature(h, signer, petition, { fullName: "Accepted before provisional cutoff" });
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      // The scratch owners answer busy, as a silent node does: no seal can be verified.
      const { seal } = split.intake;
      split.intake.seal = () => Promise.reject(new ScratchBusy("the scratch node is silent"));
      {
        h.clock.advanceMinutes(minutes);
        await expect(split.publish(h.context)).resolves.toEqual({ roots: 0, transitions: 0 });
        expect(split.publicClock.now().getTime()).toBe(floor.getTime() + minutes * 60_000);
        h.clock.advanceMinutes(minutes);
        await split.publish(h.context);
        const last = split.publicClock.now();
        expect(last.getTime()).toBe(floor.getTime() + 2 * minutes * 60_000);
        h.clock.advanceMinutes(minutes);
        await expect(split.publish(h.context)).rejects.toThrow();
        expect(split.publicClock.now()).toEqual(last);
        const provisional = await app.request("/api/clock");
        expect(provisional.headers.get("x-petitions-counts")).toBe("provisional");
        expect(provisional.headers.get("x-petitions-complete-through")).toBe(floor.toISOString());
        expect(provisional.headers.get("cache-control")).toBe("no-store");
        expect(await (await app.request("/provisional-cutoff?lang=en")).text()).toContain(
          "Signature counts are provisional",
        );
        expect(await h.database.countSubmissions(petition.petitionId)).toBe(before);
        h.clock.advanceMinutes(-minutes);
      }
      split.intake.seal = seal;
      await split.publish(h.context);
      await split.publish(h.context);
      const completed = await app.request("/api/clock");
      expect(completed.headers.get("x-petitions-counts")).toBeNull();
      expect(completed.headers.get("x-petitions-complete-through")).toBe(split.publicClock.now().toISOString());
      expect(split.lastPublicationTiming()).toEqual({
        prepareMs: expect.any(Number),
        mainMs: expect.any(Number),
        lockWaitMs: expect.any(Number),
      });
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
    } finally {
      await h.close();
    }
  },
  60_000,
);
it.skipIf(!hasScratchJournals)(
  "holds main's exclusive intake lock for no journal tick: it publishes while the node's next tick is held open",
  async () => {
    const h = await createHarness();
    const journal = await relayedJournal();
    try {
      const author = await registerMember(h);
      const signer = await registerMember(h);
      await registerMember(h);
      await h.closeSlot();
      const petition = await publish(h, author, { slug: "seal-without-tick" });
      await h.closeSlot();
      const split = await splitPublication({ main: h.database.sql, context: h.context, journal: journal.url });
      await split.publish(h.context);
      h.context.intake = split.intake;
      const before = await h.database.countSubmissions(petition.petitionId);
      const signed = await prepareSignature(h, signer, petition, { fullName: "Published past a held tick" });
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      h.clock.advanceMinutes(h.context.settings().slotMinutes);
      // No tick can end from here on: the signature is durable, so publication needs none.
      await hangJournal(journal);

      await split.publish(h.context);

      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
      // The lock is held from the end of its wait to main's commit: less than one tick.
      const { mainMs, lockWaitMs } = split.lastPublicationTiming()!;
      expect(mainMs - lockWaitMs).toBeLessThan(1_000);
    } finally {
      await journal.heal();
      await h.close();
    }
  },
  60_000,
);

import { batchDigest, ScratchBusy } from "../src/scratch.ts";

it.skipIf(!hasScratchJournals)(
  "publishes only complete main commits and recovers a lost cleanup acknowledgement",
  async () => {
    const h = await createHarness();
    const journal = await relayedJournal();
    try {
      const author = await registerMember(h),
        alice = await registerMember(h);
      await registerMember(h);
      await openLog(h);
      const p = await publish(h, author, { slug: "split-intake" });
      await h.closeSlot();
      let split = await splitPublication({ main: h.database.sql, context: h.context, journal: journal.url });
      await split.publish(h.context);
      h.context.intake = split.intake;
      const deps = await buildDependencies({
        config: h.context.config,
        region: portugal,
        storage: h.context.storage,
        serverSecret: randomBytes(32),
        mailer: { send: async () => undefined },
        clock: h.clock,
      });
      deps.context = h.context;
      deps.publicContext = { ...h.context, storage: split.publicStorage, clock: split.publicClock };
      deps.readPublicSnapshot = split.readSnapshot;
      const app = createApp(deps);
      const marker = await (await app.request("/api/clock")).json();
      const keys = await (await app.request("/api/tickets/keys")).json();
      expect(keys.keys.some((key: { destroyed: boolean }) => !key.destroyed)).toBe(true);
      expect((await app.request("/")).status).toBe(200);

      const immediate = await publish(h, author, { slug: "immediate-publication" });
      expect((await app.request("/immediate-publication")).status).toBe(200);
      expect((await app.request(`/api/petitions/${immediate.petitionId}/document`)).status).toBe(200);
      expect(
        (await h.context.storage.listTransparency(0, 1000)).some(
          (entry) => entry.petitionId === immediate.petitionId && entry.kind === "publish",
        ),
      ).toBe(true);
      expect(await h.context.storage.countLoggedSubmissions(immediate.petitionId)).toBe(0);
      expect(await (await app.request("/api/clock")).json()).toEqual(marker);
      const before = await h.database.countSubmissions(p.petitionId);
      const signed = await prepareSignature(h, alice, p, { fullName: "Synthetic Alice" });
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before);
      expect(await split.readSnapshot(() => split.publicStorage.countLoggedSubmissions(p.petitionId))).toBe(before);
      const activityBefore = await split.readSnapshot(() =>
        split.publicStorage.submissionActivity(p.petitionId, "1970-01-01", "9999-12-31"),
      );
      const update = {
        type: "progress",
        title: "Public author note",
        body: "An intentional public update.",
        outcome: null,
        evidenceUrl: "",
      } as const;
      const updateAction = { kind: "publish-update", update } as const;
      const updateNonce = await requestPetitionUpdateNonce(h.context, p.petitionId);
      const updateProof = h.fakeAssertion(
        author.credentialId,
        await lifecycleChallenge(p.petitionId, "petition-update", updateAction, updateNonce),
      );
      expect((await changePetitionUpdate(h.context, p.petitionId, updateAction, updateNonce, updateProof)).ok).toBe(
        true,
      );
      const publicChanges = await split.readSnapshot(() => split.publicStorage.listPetitionChanges(p.petitionId));
      const updateSeq = publicChanges.find((row) => row.kind === "petition-update")!.seq;
      expect(publicChanges.find((row) => row.seq === updateSeq)!.content).toContain("Public author note");
      expect(await split.readSnapshot(() => split.publicStorage.countLoggedSubmissions(p.petitionId))).toBe(before);
      const epoch = (await currentEpoch(h.context))!;
      const identities = [randomBytes(32), randomBytes(32)]
        .map((secret) => ({ secret, commitment: identityCommitment(secret) }))
        .sort((a, b) => b.commitment.localeCompare(a.commitment));
      const { secret: newcomerSecret, commitment } = identities[0]!;
      const secondCommitment = identities[1]!.commitment;
      const salt = randomBytes(32);
      const token = await deriveAdmissionToken({ epochId: epoch.epochId, commitment, salt });
      const publicKey = await importTicketPublicKey(epoch.keys.admission.publicKeySpki);
      const blinded = await blindTicket(publicKey, token);
      const privateKey = await h.context.secretBox.open(
        epoch.keys.admission.privateKeySealed!,
        `admission-key:${epoch.epochId}`,
      );
      const admission = {
        commitment,
        ticket: {
          epochId: epoch.epochId,
          salt,
          randomizer: blinded.randomizer,
          signature: await finalizeTicket(
            publicKey,
            token,
            blinded,
            await blindSignTicket(privateKey, blinded.blinded),
          ),
        },
      };
      const laggingAdmissionClock = { now: () => new Date(split.publicClock.now().getTime() - 60_000) };
      const reserved = await admit({ ...h.context, clock: laggingAdmissionClock }, admission);
      expect(reserved.ok && reserved.value).toBeTruthy();
      if (!reserved.ok || !reserved.value) throw new Error("private witness missing");
      const queued = (await split.intake.pendingGroup("members", h.context.storage)).find(
        (change) => change.commitment === commitment,
      );
      expect(queued?.slotNo).toBe(
        Math.floor(split.publicClock.now().getTime() / (h.context.settings().slotMinutes * 60_000)),
      );
      expect(await admit(h.context, admission)).toEqual(reserved);
      expect(await h.context.storage.hasCommitment("members", commitment)).toBe(false);
      const secondSalt = randomBytes(32);
      const secondToken = await deriveAdmissionToken({
        epochId: epoch.epochId,
        commitment: secondCommitment,
        salt: secondSalt,
      });
      const secondBlind = await blindTicket(publicKey, secondToken);
      const secondAdmission = {
        commitment: secondCommitment,
        ticket: {
          epochId: epoch.epochId,
          salt: secondSalt,
          randomizer: secondBlind.randomizer,
          signature: await finalizeTicket(
            publicKey,
            secondToken,
            secondBlind,
            await blindSignTicket(privateKey, secondBlind.blinded),
          ),
        },
      };
      // A signature in flight holds the intake lock in shared mode. An admission proceeds beside it,
      // and a concurrent exact retry of the earlier admission keeps its own place.
      const [secondReserved, retried] = await h.database.sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock_shared(hashtextextended(current_schema() || ':anonymous-intake', 0))`;
        return Promise.all([admit(h.context, secondAdmission), admit(h.context, admission)]);
      });
      expect(retried).toEqual(reserved);
      expect(secondReserved).toMatchObject({
        ok: true,
        value: { added: [commitment, secondCommitment], batchNo: reserved.value.batchNo + 1 },
      });
      expect(await admit(h.context, admission)).toEqual(reserved);
      const publicLeaves = (await h.context.storage.listGroupLeaves("members")).map((leaf) => leaf.commitment);
      const leaves = [...publicLeaves, ...reserved.value.added];
      expect(groupRoot(leaves)).toBe(reserved.value.root);
      expect((await (await app.request("/api/groups/members")).json()).commitments).not.toContain(commitment);
      const newcomer = await prepareSignature(
        h,
        { ...alice, identitySecret: newcomerSecret, commitment },
        p,
        { fullName: "Synthetic newcomer" },
        leaves,
      );
      const originalSettings = h.context.settings();
      h.changeSettings({ anonymityFloor: publicLeaves.length + 1 });
      expect(await submitBody(h, newcomer.body)).toMatchObject({ ok: false, error: "root-below-floor" });
      h.context.adoptSettings(originalSettings);
      expect(
        await submitBody(h, { ...newcomer.body, proof: { ...newcomer.body.proof, merkleTreeRoot: "0" } }),
      ).toMatchObject({ ok: false, error: "root-unknown" });
      expect((await submitBody(h, newcomer.body)).ok).toBe(true);
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before);
      expect(await (await app.request("/api/clock")).json()).toEqual(marker);
      // A process started again on the journal must reconstruct the same witness from it, not from memory.
      await split.node.close();
      split = await splitPublication({ main: h.database.sql, context: h.context, journal: journal.url });
      h.context.intake = split.intake;
      expect(await admit(h.context, admission)).toEqual(reserved);
      expect((await submitBody(h, newcomer.body)).ok).toBe(true);
      expect(await h.context.storage.countWithdrawalNotices(p.petitionId, new Date("2100-01-01"))).toBe(0);
      await expect(split.publish(h.context)).resolves.toEqual({ roots: 0, transitions: 0 });
      h.clock.advanceMinutes(15);
      const seal = split.intake.seal;
      split.intake.seal = async () => {
        throw new Error("scratch shard completeness unavailable");
      };
      await expect(split.publish(h.context)).rejects.toThrow("scratch shard completeness unavailable");
      expect(await (await app.request("/api/clock")).json()).toEqual(marker);
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before);
      await h.database.sql.unsafe(
        `create function fail_clock() returns trigger language plpgsql as $$ begin raise exception 'injected publication failure'; end $$; create trigger fail_clock before update on publication_state for each row execute function fail_clock()`,
      );
      let passes = 0;
      let withdrawal: Awaited<ReturnType<typeof withdraw>> | undefined;
      split.intake.seal = async (cutoff, storage) => {
        const batches = await seal(cutoff, storage);
        if (++passes === 1) {
          // Another replica can finish intake for the closing slot after preparation.
          const laggingClock = { now: () => new Date(cutoff.getTime() - 60_000) };
          withdrawal = await withdraw({ ...h, context: { ...h.context, clock: laggingClock } }, alice, p);
          expect(withdrawal.result.ok).toBe(true);
          expect((await withdraw(h, alice, p)).result).toEqual(withdrawal.result);
          expect(batches.flatMap((batch) => batch.operations).some((op) => op.kind === "withdrawal")).toBe(false);
        } else {
          expect(batches.flatMap((batch) => batch.operations).some((op) => op.kind === "withdrawal")).toBe(true);
        }
        return batches;
      };
      await expect(split.publish(h.context)).rejects.toThrow("injected publication failure");
      expect(passes).toBe(2);
      if (!withdrawal) throw new Error("intake did not run between publication passes");
      split.intake.seal = seal;
      expect(await h.context.storage.hasCommitment("members", commitment)).toBe(false);
      expect(await h.context.storage.hasCommitment("members", secondCommitment)).toBe(false);
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before);
      expect(await (await app.request("/api/clock")).json()).toEqual(marker);
      expect(await split.readSnapshot(() => split.publicStorage.countLoggedSubmissions(p.petitionId))).toBe(before);
      expect(
        await split.readSnapshot(() =>
          split.publicStorage.submissionActivity(p.petitionId, "1970-01-01", "9999-12-31"),
        ),
      ).toEqual(activityBefore);
      const removeAction = { kind: "remove-update", seq: updateSeq } as const;
      const removeNonce = await requestPetitionUpdateNonce(h.context, p.petitionId);
      const removeProof = h.fakeAssertion(
        author.credentialId,
        await lifecycleChallenge(p.petitionId, "petition-update", removeAction, removeNonce),
      );
      expect((await changePetitionUpdate(h.context, p.petitionId, removeAction, removeNonce, removeProof)).ok).toBe(
        true,
      );
      const redactedChanges = await split.readSnapshot(() => split.publicStorage.listPetitionChanges(p.petitionId));
      expect(JSON.parse(redactedChanges.find((row) => row.seq === updateSeq)!.content)).toEqual({ redacted: true });
      await h.database.sql`drop trigger fail_clock on publication_state`;

      const removeImported = split.intake.removeImported;
      split.intake.removeImported = async () => {
        throw new Error("lost cleanup acknowledgement");
      };
      await expect(split.publish(h.context)).rejects.toThrow("lost cleanup");
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before + 2);
      expect(await split.readSnapshot(() => split.publicStorage.countLoggedSubmissions(p.petitionId))).toBe(before + 2);
      const publishedActivity = await split.readSnapshot(() =>
        split.publicStorage.submissionActivity(p.petitionId, "1970-01-01", "9999-12-31"),
      );
      expect(publishedActivity.reduce((sum, row) => sum + row.count, 0)).toBe(before + 2);
      expect(
        JSON.parse(
          (await split.readSnapshot(() => split.publicStorage.listPetitionChanges(p.petitionId))).find(
            (row) => row.seq === updateSeq,
          )!.content,
        ),
      ).toEqual({ redacted: true });
      expect(await h.context.storage.hasCommitment("members", commitment)).toBe(true);
      expect((await h.context.storage.listGroupLeaves("members")).slice(-2).map((leaf) => leaf.commitment)).toEqual([
        commitment,
        secondCommitment,
      ]);
      expect(await h.context.storage.findGroupRoot("members", reserved.value.root)).toMatchObject({
        root: reserved.value.root,
        logged: true,
      });
      expect(await h.context.storage.countWithdrawalNotices(p.petitionId, new Date("2100-01-01"))).toBe(1);
      expect(
        await submitWithdrawal(h.context, {
          petitionId: p.petitionId,
          challenge: withdrawal.challenge,
          proof: withdrawal.proof,
        }),
      ).toEqual(withdrawal.result);
      expect(await admit(h.context, admission)).toEqual({ ok: true, value: undefined });
      const originalBatches = await seal(h.clock.now(), h.context.storage);
      split.intake.removeImported = removeImported;
      await split.publish(h.context);
      expect((await withdraw(h, alice, p)).result).toEqual(withdrawal.result);
      const withdrawals = split.node.shards.shard(17).copy().operations;
      expect(withdrawals.some((operation) => operation.kind === "withdrawal")).toBe(false);
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before + 2);
      // Recovery may carry the same operations in a new batch. The receipt binds the
      // operation independently of its envelope and an altered replay must fail closed.
      const publishedClock = await (await app.request("/api/clock")).json();
      const rebatch = originalBatches.map((batch) => ({ ...batch, id: randomUUID() }));
      split.intake.seal = async () => rebatch;
      await expect(split.publish(h.context)).resolves.toEqual({ roots: 0, transitions: 0 });
      split.intake.seal = async () =>
        rebatch.map((batch) => ({
          ...batch,
          certificate: { ...batch.certificate!, epoch: "999" },
        }));
      await expect(split.publish(h.context)).rejects.toThrow("was not sealed by its shard's owner");
      const duplicateIds = rebatch.map(({ id }) => id);
      expect(await h.database.sql`select id from intake_batches where id in ${h.database.sql(duplicateIds)}`).toEqual(
        [],
      );
      const changed = rebatch[0]!.operations.map((op, index) => (index === 0 ? { ...op, slotNo: op.slotNo - 1 } : op));
      const { certificate } = rebatch[0]!;
      split.intake.seal = async () => [
        {
          id: randomUUID(),
          operations: changed,
          digest: batchDigest(changed),
          certificate: certificate!,
        },
      ];
      await expect(split.publish(h.context)).rejects.toThrow("does not match its receipt");
      const prior = rebatch[0]!.operations[0]!;
      const future = {
        ...prior,
        id: "future-operation",
        slotNo: Math.floor(h.clock.now().getTime() / (prior.slotMinutes * 60_000)),
      };
      const futureBatch = {
        id: randomUUID(),
        operations: [future],
        digest: batchDigest([future]),
        certificate: certificate!,
      };
      split.intake.seal = async () => [futureBatch];
      await expect(split.publish(h.context)).resolves.toEqual({ roots: 0, transitions: 0 });
      expect(await h.context.storage.intakeOperationExists(future.id)).toBe(false);
      const overlapping = [prior, future];
      split.intake.seal = async () => [
        {
          id: randomUUID(),
          operations: overlapping,
          digest: batchDigest(overlapping),
          certificate: certificate!,
        },
      ];
      await expect(split.publish(h.context)).rejects.toThrow("batch spanning this cutoff");
      const stale = { ...prior, id: "unrecognized-old-replay" };
      split.intake.seal = async () => [
        {
          id: randomUUID(),
          operations: [stale],
          digest: batchDigest([stale]),
          certificate: certificate!,
        },
      ];
      const later = { now: () => new Date(h.clock.now().getTime() + 15 * 60_000) };
      await expect(split.publish({ ...h.context, clock: later })).rejects.toThrow("late intake operation");
      expect(await h.context.storage.intakeOperationExists(stale.id)).toBe(false);
      expect(await (await app.request("/api/clock")).json()).toEqual(publishedClock);
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before + 2);
      split.intake.seal = seal;
      // The same accepted request remains successful after a complete handoff.
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      // Renewal must not strand a witness reserved against the established older generation.
      expect((await renew(h, { overlapDays: 365 })).ok).toBe(true);
      const thirdCommitment = identityCommitment(randomBytes(32));
      const thirdSalt = randomBytes(32);
      const thirdToken = await deriveAdmissionToken({
        epochId: epoch.epochId,
        commitment: thirdCommitment,
        salt: thirdSalt,
      });
      const thirdBlinded = await blindTicket(publicKey, thirdToken);
      const thirdSignature = await finalizeTicket(
        publicKey,
        thirdToken,
        thirdBlinded,
        await blindSignTicket(privateKey, thirdBlinded.blinded),
      );
      const thirdAdmission = {
        commitment: thirdCommitment,
        ticket: {
          epochId: epoch.epochId,
          salt: thirdSalt,
          randomizer: thirdBlinded.randomizer,
          signature: thirdSignature,
        },
      };
      expect(await admit(h.context, thirdAdmission)).toMatchObject({ ok: true, value: { groupId: "members" } });
      await h.context.storage.setGroupOverlap("members", h.clock.now(), null);
      // With no floor, only the reserved change holds the older generation open.
      h.changeSettings({ anonymityFloor: 0 });
      expect(await closeEndedGenerations(h.context)).toBe(0);
      h.clock.advanceMinutes(15);
      await split.publish(h.context);
      const originalIds = originalBatches.map(({ id }) => id);
      expect(await h.database.sql`select id from intake_batches where id in ${h.database.sql(originalIds)}`).toEqual(
        [],
      );
      const finalized = originalBatches.flatMap((batch) => batch.operations).find((op) => op.kind === "submission")!;
      expect(await h.context.storage.intakeOperationExists(finalized.id)).toBe(false);
      const retained = originalBatches.flatMap((batch) => batch.operations).find((op) => op.kind === "withdrawal")!;
      expect(
        (await h.database.sql`select batch_id from intake_operations where id = ${retained.id}`)[0]?.batchId,
      ).toBeNull();
      split.intake.seal = async () => originalBatches;
      await expect(split.publish(h.context)).resolves.toEqual({ roots: 0, transitions: 0 });
      expect(await h.database.countSubmissions(p.petitionId)).toBe(before + 2);
      expect((await submitBody(h, signed.body)).ok).toBe(true);
      const forged = [{ ...finalized, row: { ...finalized.row, id: randomUUID() } }];
      const finalizedBatch = originalBatches.find((batch) => batch.operations.includes(finalized))!;
      split.intake.seal = async () => [
        {
          id: randomUUID(),
          operations: forged,
          digest: batchDigest(forged),
          certificate: finalizedBatch.certificate!,
        },
      ];
      await expect(split.publish(h.context)).rejects.toThrow("late intake operation");
      split.intake.seal = seal;
      expect(await h.context.storage.hasCommitment("members", thirdCommitment)).toBe(true);
      // Publication adopted the stored settings again.
      h.changeSettings({ anonymityFloor: 0 });
      await closeEndedGenerations(h.context);
      expect(
        (await h.context.storage.listGroupGenerations("members")).find((g) => g.groupId === "members")?.closedAt,
      ).toBeInstanceOf(Date);
      // A token spent in the closed generation cannot queue an unimportable replay into the new one.
      expect(await admit(h.context, admission)).toEqual({ ok: false, error: "admission-invalid" });
      expect(await split.intake.pendingGroup("members.2", h.context.storage)).toEqual([]);
    } finally {
      await h.close();
    }
  },
);
