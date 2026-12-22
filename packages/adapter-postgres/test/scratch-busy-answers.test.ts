// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What a signer keeps when scratch answered busy: the request can be sent again and is counted once. */
import { expect, it } from "vitest";
import { sha256 } from "@petitions/crypto";
import { DEFAULT_TREE_DEPTH, signMigration } from "@petitions/crypto/semaphore-identity";
import { migrate, requestWithdrawalChallenge, submitWithdrawal, today, SITE_WIDE } from "@petitions/core";
import {
  artifacts,
  groupCommitments,
  publish,
  registerMember,
  type Member,
  renew,
} from "@petitions/test-helpers/integration/actors";
import { createHarness } from "@petitions/test-helpers/integration/harness";
import { buildWithdrawalProof } from "@petitions/test-helpers/proofs";
import { ScratchBusy } from "../src/scratch.ts";
import {
  hangJournal,
  hasScratchJournals,
  relayedJournal,
  splitPublication,
} from "@petitions/test-helpers/integration/scratch";

it.skipIf(!hasScratchJournals)(
  "keeps a withdrawal's challenge and a migration's place when the first answer was busy",
  async () => {
    const h = await createHarness();
    const main = h.database.sql;
    const journal = await relayedJournal();
    try {
      const author = await registerMember(h);
      const signer = await registerMember(h);
      const otherSigner = await registerMember(h);
      await h.closeSlot();
      const petition = await publish(h, author, { slug: "scratch-busy" });
      await h.closeSlot();
      const split = await splitPublication({ main, context: h.context, journal: journal.url });
      await split.publish(h.context);
      h.context.intake = split.intake;
      expect((await renew(h, { overlapDays: 365 })).ok).toBe(true);
      const migration = {
        groupId: "members.2",
        commitment: signer.commitment,
        migration: await signMigration(signer.identitySecret, "members.2"),
      };
      const day = today(h.context);
      const places = await h.context.storage.budgetSpent("admission", SITE_WIDE, day);
      async function withdrawalProof(member: Member, challenge: Uint8Array) {
        return buildWithdrawalProof(
          {
            identitySecret: member.identitySecret,
            commitments: await groupCommitments(h),
            treeDepth: DEFAULT_TREE_DEPTH,
            artifacts,
          },
          petition.petitionId,
          petition.versionHash,
          challenge,
        );
      }
      const challenge = await requestWithdrawalChallenge(h.context);
      const withdrawal = {
        petitionId: petition.petitionId,
        challenge,
        proof: await withdrawalProof(signer, challenge),
      };
      const competing = { ...withdrawal, proof: await withdrawalProof(otherSigner, challenge) };
      const challengeHash = await sha256(challenge);
      // The node's journal stops answering: nothing it takes can be confirmed durable.
      await hangJournal(journal);
      await expect(submitWithdrawal(h.context, structuredClone(withdrawal))).rejects.toBeInstanceOf(ScratchBusy);
      const [reservation] =
        await main`select reserved_for, expires_at from challenges where challenge_hash = ${challengeHash}`;
      expect(reservation?.reservedFor).toBeInstanceOf(Uint8Array);
      expect(await submitWithdrawal(h.context, competing)).toEqual({ ok: false, error: "challenge-invalid" });
      await expect(migrate(h.context, migration)).rejects.toBeInstanceOf(ScratchBusy);
      expect(await h.context.storage.budgetSpent("admission", SITE_WIDE, day)).toBe(places + 1);

      await journal.heal();
      expect((await migrate(h.context, migration)).ok).toBe(true);
      expect(await h.context.storage.budgetSpent("admission", SITE_WIDE, day)).toBe(places + 1);
      expect((await submitWithdrawal(h.context, structuredClone(withdrawal))).ok).toBe(true);
      const cappedChallenge = await requestWithdrawalChallenge(h.context);
      expect(
        (
          await submitWithdrawal(h.context, {
            petitionId: petition.petitionId,
            challenge: cappedChallenge,
            proof: await withdrawalProof(signer, cappedChallenge),
          })
        ).ok,
      ).toBe(true);
      expect(
        (await main`select reserved_for from challenges where challenge_hash = ${await sha256(cappedChallenge)}`)[0],
      ).toEqual({ reservedFor: null });
    } finally {
      await journal.heal();
      await h.close();
    }
  },
  60_000,
);
