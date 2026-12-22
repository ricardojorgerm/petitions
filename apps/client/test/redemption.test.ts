// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, toBase64Url, fromBase64Url } from "@petitions/crypto";
import { ensureTicketEpochs, runGroupBatch } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  groupCommitments,
  prepareSignature,
  publish,
  registerMember,
  submitBody,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";

describe("tickets and uniform redemption", () => {
  let harness: TestHarness;
  let author: Member;
  let members: Member[];
  let petition: PublishedPetition;
  let otherPetition: PublishedPetition;

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    members = [await registerMember(harness), await registerMember(harness), await registerMember(harness)];
    await openLog(harness); // logged, so the members count toward the floor
    petition = await publish(harness, author);
    otherPetition = await publish(harness, author);
  });
  afterAll(() => harness.close());

  const count = () => harness.database.countSubmissions(petition.petitionId);

  it("a ticket names no petition; the proof binds it to its exact ciphertext, petition and version", async () => {
    const { body } = await prepareSignature(harness, members[0]!, petition, {
      fullName: "Ana",
    });
    const tampered = fromBase64Url(body.ciphertext);
    tampered[tampered.length - 1]! ^= 1;
    expect(await submitBody(harness, { ...body, ciphertext: toBase64Url(tampered) })).toEqual({
      ok: false,
      error: "proof-invalid",
    });
    expect(
      await submitBody(harness, {
        ...body,
        ticket: { ...body.ticket, salt: toBase64Url(randomBytes(32)) },
      }),
    ).toEqual({ ok: false, error: "ticket-invalid" });
    expect(
      await submitBody(harness, {
        ...body,
        petitionId: otherPetition.petitionId,
        versionHash: toBase64Url(otherPetition.versionHash),
      }),
    ).toEqual({
      ok: false,
      error: "proof-invalid",
    });
    expect(
      await submitBody(harness, {
        ...body,
        versionHash: toBase64Url(randomBytes(32)),
      }),
    ).toEqual({ ok: false, error: "version-mismatch" });
    expect(await submitBody(harness, { ...body, ticket: { ...body.ticket, epochId: "1999-01-01" } })).toEqual({
      ok: false,
      error: "epoch-not-redeemable",
    });
    expect(await count()).toBe(1);
    // None of the failures consumed the ticket.
    expect(await submitBody(harness, body)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await count()).toBe(2);
  });

  it("an identical retry returns the same success and adds nothing", async () => {
    const { body } = await prepareSignature(harness, members[1]!, petition, {
      fullName: "Bea",
    });
    expect(await submitBody(harness, body)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await submitBody(harness, body)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await count()).toBe(3);
  });

  it("a failed proof leaves the ticket unspent", async () => {
    const { body } = await prepareSignature(harness, members[2]!, petition, {
      fullName: "Carla",
    });
    const brokenProof = {
      ...body.proof,
      points: body.proof.points.map(() => "1") as typeof body.proof.points,
    };
    expect(await submitBody(harness, { ...body, proof: brokenProof })).toEqual({
      ok: false,
      error: "proof-invalid",
    });
    expect(await submitBody(harness, body)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await count()).toBe(4);
  });

  it("concurrent use of one ticket yields one row and a full rollback for the others", async () => {
    const first = await prepareSignature(harness, members[0]!, petition, {
      fullName: "Ana",
    });
    // Same ticket, a second proof (different points): a different submission body.
    const { buildSigningProof } = await import("@petitions/test-helpers/proofs");
    const { artifacts } = await import("@petitions/test-helpers/integration/actors");
    const { ciphertextHash } = await import("@petitions/crypto");
    const otherProof = await buildSigningProof(
      {
        identitySecret: members[0]!.identitySecret,
        commitments: await groupCommitments(harness),
        treeDepth: harness.context.config.treeDepth,
        artifacts,
      },
      petition.petitionId,
      petition.versionHash,
      await ciphertextHash(fromBase64Url(first.body.ciphertext)),
      first.ticket.token,
    );
    const before = await count();
    await harness.closeSlot();
    const logBefore = (await harness.context.storage.listSubmissionsLog(petition.petitionId, 0, 1000)).length;
    const results = await Promise.all([
      submitBody(harness, first.body),
      submitBody(harness, { ...first.body, proof: otherProof }),
      submitBody(harness, { ...first.body, proof: otherProof }),
    ]);
    const successes = results.filter((result) => result.ok).length;
    expect(await count()).toBe(before + 1);
    await harness.closeSlot();
    expect((await harness.context.storage.listSubmissionsLog(petition.petitionId, 0, 1000)).length).toBe(logBefore + 1);
    // The winner's identical retries succeed; the other body is refused.
    expect(successes).toBeGreaterThanOrEqual(1);
    expect(
      results.filter((result) => !result.ok).every((result) => !result.ok && result.error === "ticket-spent"),
    ).toBe(true);
  });

  it("proofs against unpublished or below-floor roots are rejected", async () => {
    const newcomer = await registerMember(harness);
    // The newcomer is not in any published batch yet: proving against a self-built tree gives an unknown root.
    const commitments = [...(await groupCommitments(harness)), newcomer.commitment];
    const { body } = await prepareSignature(harness, newcomer, petition, { fullName: "Nova" }, commitments);
    expect(await submitBody(harness, body)).toEqual({
      ok: false,
      error: "root-unknown",
    });
    // The change publishes its own root at once; the same identity then signs normally.
    expect(await runGroupBatch(harness.context)).toHaveLength(1);
    expect(await runGroupBatch(harness.context)).toEqual([]); // nothing pending: no second root
    expect(
      (
        await submitBody(
          harness,
          (
            await prepareSignature(harness, newcomer, petition, {
              fullName: "Nova",
            })
          ).body,
        )
      ).ok,
    ).toBe(true);
  });

  it("refuses roots below the anonymity floor", async () => {
    const small = await createHarness({ anonymityFloor: 10 });
    try {
      const smallAuthor = await registerMember(small);
      const member = await registerMember(small);
      await ensureTicketEpochs(small.context);
      await runGroupBatch(small.context);
      const smallPetition = await publish(small, smallAuthor);
      const { body } = await prepareSignature(small, member, smallPetition, {
        fullName: "Só",
      });
      expect(await submitBody(small, body)).toEqual({
        ok: false,
        error: "root-below-floor",
      });
    } finally {
      await small.close();
    }
  });
});
