// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "@petitions/crypto";
import { publishPetition, requestWithdrawalChallenge, submitWithdrawal, today } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  prepareSignature,
  preparePublish,
  publish,
  registerMember,
  sign,
  submitBody,
  withdraw,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";

describe("withdrawal binding", () => {
  let harness: TestHarness;
  let author: Member;
  let alice: Member;
  let petition: PublishedPetition;
  let otherPetition: PublishedPetition;

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    alice = await registerMember(harness);
    await registerMember(harness);
    await openLog(harness); // logged, so the members count toward the floor
    petition = await publish(harness, author);
    otherPetition = await publish(harness, author);
  });
  afterAll(() => harness.close());

  it("a signing proof cannot be replayed as a withdrawal", async () => {
    const { body } = await prepareSignature(harness, alice, petition, {
      fullName: "Alice",
    });
    expect((await submitBody(harness, body)).ok).toBe(true);
    const challenge = await requestWithdrawalChallenge(harness.context);
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge,
        proof: body.proof,
      }),
    ).toEqual({
      ok: false,
      error: "proof-invalid",
    });
  });

  it("a used or unknown challenge is rejected; a cross-petition proof is rejected", async () => {
    const { buildWithdrawalProof } = await import("@petitions/test-helpers/proofs");
    const { artifacts, groupCommitments } = await import("@petitions/test-helpers/integration/actors");
    const proveOver = async (challenge: Uint8Array) =>
      buildWithdrawalProof(
        {
          identitySecret: alice.identitySecret,
          commitments: await groupCommitments(harness),
          treeDepth: harness.context.config.treeDepth,
          artifacts,
        },
        petition.petitionId,
        petition.versionHash,
        challenge,
      );
    const first = await withdraw(harness, alice, petition);
    expect(first.result.ok).toBe(true);
    // The same notice again is its exact retry, answered as accepted; a new proof over the used challenge is not.
    const retry = { petitionId: petition.petitionId, challenge: first.challenge, proof: first.proof };
    expect(await submitWithdrawal(harness.context, retry)).toEqual({ ok: true, value: undefined });
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge: first.challenge,
        proof: await proveOver(first.challenge),
      }),
    ).toEqual({
      ok: false,
      error: "challenge-invalid",
    });
    const forOther = await withdraw(harness, alice, otherPetition);
    expect(forOther.result.ok).toBe(true);
    const fresh = await requestWithdrawalChallenge(harness.context);
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge: fresh,
        proof: forOther.proof,
      }),
    ).toEqual({
      ok: false,
      error: "proof-invalid",
    });
    const unknown = randomBytes(32);
    const proof = await proveOver(unknown);
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge: unknown,
        proof,
      }),
    ).toEqual({
      ok: false,
      error: "challenge-invalid",
    });
  });

  it("checks the challenge before the proof, and a refused proof leaves the challenge usable", async () => {
    const { proveWithdrawal } = await import("@petitions/test-helpers/integration/actors");
    const notice = async (challenge: Uint8Array, breakProof: boolean) => {
      const proof = await proveWithdrawal(harness, author, otherPetition, challenge);
      if (breakProof) proof.points.reverse();
      return submitWithdrawal(harness.context, { petitionId: otherPetition.petitionId, challenge, proof });
    };
    expect(await notice(randomBytes(32), true)).toEqual({ ok: false, error: "challenge-invalid" });
    const challenge = await requestWithdrawalChallenge(harness.context);
    expect(await notice(challenge, true)).toEqual({ ok: false, error: "proof-invalid" });
    expect(await notice(challenge, false)).toEqual({ ok: true, value: undefined });
  });

  it("an expired challenge is rejected", async () => {
    const challenge = await requestWithdrawalChallenge(harness.context);
    // Five minutes, rounded up to slots and counted from the slot's start: past five plus two slots, it has expired.
    harness.clock.advanceMinutes(5 + 2 * harness.context.settings().slotMinutes);
    const { buildWithdrawalProof } = await import("@petitions/test-helpers/proofs");
    const { artifacts, groupCommitments } = await import("@petitions/test-helpers/integration/actors");
    const proof = await buildWithdrawalProof(
      {
        identitySecret: alice.identitySecret,
        commitments: await groupCommitments(harness),
        treeDepth: harness.context.config.treeDepth,
        artifacts,
      },
      petition.petitionId,
      petition.versionHash,
      challenge,
    );
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge,
        proof,
      }),
    ).toEqual({
      ok: false,
      error: "challenge-invalid",
    });
  });

  it("acknowledges capped requests and their retries, then accepts a new day's notice", async () => {
    const count = () => harness.context.storage.countWithdrawalNotices(petition.petitionId, new Date("2100-01-01"));
    const capped = await withdraw(harness, alice, petition);
    expect(capped.result).toEqual({ ok: true, value: undefined });
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge: capped.challenge,
        proof: capped.proof,
      }),
    ).toEqual(capped.result);
    expect(await count()).toBe(1);
    harness.clock.advanceMinutes(24 * 60);
    await harness.context.storage.purgeExpired(harness.clock.now(), today(harness.context));
    expect(await harness.database.sql`select 1 from budgets where budget = 'withdrawal-place'`).toHaveLength(0);
    const next = await Promise.all([withdraw(harness, alice, petition), withdraw(harness, alice, petition)]);
    expect(next.map((attempt) => attempt.result)).toEqual([capped.result, capped.result]);
    expect(await count()).toBe(2);
  });
});

describe("permanent freeze at publish", () => {
  let harness: TestHarness;
  let author: Member;
  let members: Member[];

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    members = [await registerMember(harness), await registerMember(harness)];
    await openLog(harness); // logged, so the members count toward the floor
  });
  afterAll(() => harness.close());

  it("D cannot change after publish, even after every signature has a withdrawal notice", async () => {
    const petition = await publish(harness, author);
    for (const member of members) expect((await sign(harness, member, petition, { fullName: "X" })).ok).toBe(true);
    for (const member of [author, ...members]) expect((await withdraw(harness, member, petition)).result.ok).toBe(true);
    const sql = harness.database.sql;
    await expect(
      sql`update petition_versions set document = '{}' where petition_id = ${petition.petitionId}`,
    ).rejects.toThrow(/immutable/);
    await expect(sql`delete from petition_versions where petition_id = ${petition.petitionId}`).rejects.toThrow(
      /immutable/,
    );
    await expect(
      sql`insert into petition_versions (petition_id, version_hash, document, publish_evidence, day)
        values (${petition.petitionId}, ${new Uint8Array(32)}, '{}', '{}', '2026-10-25')`,
    ).rejects.toThrow(/duplicate key/);
    const stored = await harness.context.storage.getPetition(petition.petitionId);
    expect(stored?.state).toBe("open");
    expect(stored?.currentVersionHash).toEqual(petition.versionHash);
  });

  it("rejects malformed publish requests", async () => {
    const base = (await preparePublish(harness, author)).request;
    const cases: Array<[string, Partial<typeof base>]> = [
      ["document-invalid", { document: { ...base.document, extra: 1 } as typeof base.document }],
      ["document-invalid", { document: { ...base.document, title: "x" } }],
      ["ciphertext-size", { authorCiphertext: new Uint8Array(10) }],
      ["assertion-invalid", { assertion: { credentialId: author.credentialId, challenge: "nope" } }],
    ];
    for (const [error, change] of cases)
      expect(await publishPetition(harness.context, { ...base, ...change })).toEqual({ ok: false, error });
    const other = await preparePublish(harness, members[0]!);
    const wrongAuthor = {
      ...other.request,
      assertion: harness.fakeAssertion(author.credentialId, new Uint8Array(32)),
    };
    expect((await publishPetition(harness.context, wrongAuthor)).ok).toBe(false);
    const badSlug = await preparePublish(harness, author, {
      slug: "Not A Slug",
    });
    expect(await publishPetition(harness.context, badSlug.request)).toEqual({
      ok: false,
      error: "slug-invalid",
    });
    const taken = await preparePublish(harness, author, { slug: "same-slug" });
    expect((await publishPetition(harness.context, taken.request)).ok).toBe(true);
    const again = await preparePublish(harness, author, { slug: "same-slug" });
    expect(await publishPetition(harness.context, again.request)).toEqual({
      ok: false,
      error: "slug-taken",
    });
    const past = await preparePublish(harness, author, { closesInDays: -1 });
    expect(await publishPetition(harness.context, past.request)).toEqual({
      ok: false,
      error: "dates-invalid",
    });
    // An account whose keyring, and so its recovery code, was never made.
    await harness.database.sql`delete from keyrings where account_id = ${members[1]!.accountId}`;
    const noRecovery = await preparePublish(harness, members[1]!);
    expect(await publishPetition(harness.context, noRecovery.request)).toEqual({
      ok: false,
      error: "recovery-missing",
    });
  });
});
