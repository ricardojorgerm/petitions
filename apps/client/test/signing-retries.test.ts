// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Retries of the signing and withdrawal services leave the caller's request as it was, so a repeat is answered as a
 * retry.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type CoreContext, requestWithdrawalChallenge, submitSignature, submitWithdrawal } from "@petitions/core";
import { fromBase64Url } from "@petitions/crypto";
import { DEFAULT_TREE_DEPTH } from "@petitions/crypto/semaphore";
import { semaphoreArtifactPaths } from "@petitions/crypto/artifacts";
import { buildWithdrawalProof } from "@petitions/test-helpers/proofs";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  groupCommitments,
  prepareSignature,
  publish,
  registerMember,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";

let harness: TestHarness;
let alice: Member;
let petition: PublishedPetition;

beforeAll(async () => {
  harness = await createHarness();
  const author = await registerMember(harness);
  alice = await registerMember(harness);
  await registerMember(harness);
  await registerMember(harness);
  await openLog(harness);
  petition = await publish(harness, author);
});
afterAll(() => harness.close());

it("answers the same signing request object twice, and counts it once", async () => {
  const { body } = await prepareSignature(harness, alice, petition, { fullName: "Alice Silva" });
  const request = {
    petitionId: body.petitionId,
    versionHash: fromBase64Url(body.versionHash),
    ciphertext: fromBase64Url(body.ciphertext),
    ticket: {
      epochId: body.ticket.epochId,
      salt: fromBase64Url(body.ticket.salt),
      randomizer: fromBase64Url(body.ticket.randomizer),
      signature: fromBase64Url(body.ticket.signature),
    },
    proof: structuredClone(body.proof),
  };
  const before = await harness.database.countSubmissions(petition.petitionId);
  expect(await submitSignature(harness.context, "member", request)).toEqual({ ok: true, value: undefined });
  expect(request.proof).toEqual(body.proof);
  expect(await submitSignature(harness.context, "member", request)).toEqual({ ok: true, value: undefined });
  expect(await harness.database.countSubmissions(petition.petitionId)).toBe(before + 1);
});

it("acknowledges a withdrawal main holds while scratch cannot be read, and fails one it does not", async () => {
  const challenge = await requestWithdrawalChallenge(harness.context);
  const proof = await buildWithdrawalProof(
    {
      identitySecret: alice.identitySecret,
      commitments: await groupCommitments(harness),
      treeDepth: DEFAULT_TREE_DEPTH,
      artifacts: semaphoreArtifactPaths(DEFAULT_TREE_DEPTH),
    },
    petition.petitionId,
    petition.versionHash,
    challenge,
  );
  const scratchDown = {
    ...harness.context,
    intake: {
      find: async () => {
        throw new Error("scratch unavailable");
      },
    } as unknown as NonNullable<CoreContext["intake"]>,
  };
  const request = { petitionId: petition.petitionId, challenge, proof };
  const published = vi.spyOn(harness.context.storage, "intakeOperationExists").mockResolvedValue(true);
  try {
    expect(await submitWithdrawal(scratchDown, request)).toEqual({ ok: true, value: undefined });
    published.mockResolvedValue(false);
    await expect(submitWithdrawal(scratchDown, request)).rejects.toThrow("scratch unavailable");
  } finally {
    published.mockRestore();
  }
});
