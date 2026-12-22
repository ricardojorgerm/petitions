// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportChallenge, LABELS, randomBytes, reviewedCountChallenge, sealRecord, toHex } from "@petitions/crypto";
import {
  confirmExport,
  currentEpoch,
  ensureTicketEpochs,
  fetchExport,
  prepareExport,
  publishPetition,
  publishReviewedCount,
  requestLifecycleNonce,
  runGroupBatch,
  submitSignature,
  requestWithdrawalChallenge,
  submitWithdrawal,
} from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  preparePublish,
  publish,
  registerMember,
  transition,
  withdraw,
  type Member,
  type PublishedPetition,
} from "@petitions/test-helpers/integration/actors";

describe("service error paths", () => {
  let harness: TestHarness;
  let author: Member;
  let other: Member;
  let petition: PublishedPetition;

  beforeAll(async () => {
    harness = await createHarness({ fields: { allowCustom: false } });
    author = await registerMember(harness);
    other = await registerMember(harness);
    await registerMember(harness);
    await ensureTicketEpochs(harness.context);
    await runGroupBatch(harness.context);
    petition = await publish(harness, author);
  });
  afterAll(() => harness.close());

  it("publish refuses mismatched region, undertaking, group, fields and wraps", async () => {
    const { request } = await preparePublish(harness, author);
    const document = request.document;
    const cases: Array<[string, unknown]> = [
      ["region-mismatch", { ...document, regionPack: { id: "es", version: "1.0.0" } }],
      [
        "undertaking-mismatch",
        {
          ...document,
          undertaking: {
            version: "pt-0",
            textHash: document.undertaking.textHash,
          },
        },
      ],
      [
        "undertaking-mismatch",
        {
          ...document,
          undertaking: { version: "pt-1", textHash: "0".repeat(64) },
        },
      ],
      ["group-unavailable", { ...document, eligibleGroup: "attested:pt" }],
      [
        "fields-unknown",
        {
          ...document,
          signerFields: [
            {
              ...document.signerFields[0]!,
              validators: [{ id: "x/none", version: 1 }],
            },
          ],
        },
      ],
      [
        "custom-fields-not-allowed",
        {
          ...document,
          signerFields: [
            {
              ...document.signerFields[0]!,
              labelKey: undefined,
              label: { "pt-PT": "Nome" },
            },
          ],
        },
      ],
      // A field the catalog does not have is custom, even under a catalog label key.
      [
        "custom-fields-not-allowed",
        { ...document, signerFields: [{ ...document.signerFields[0]!, id: "favouriteColour" }] },
      ],
      // So is a catalog field changed in how its answer is kept.
      [
        "custom-fields-not-allowed",
        { ...document, signerFields: [{ ...document.signerFields[0]!, privacyClass: "other" }] },
      ],
    ];
    for (const [error, changed] of cases) {
      const result = await publishPetition(harness.context, {
        ...request,
        document: JSON.parse(JSON.stringify(changed)),
      });
      expect([error, result]).toEqual([error, { ok: false, error }]);
    }
    expect(
      await publishPetition(harness.context, {
        ...request,
        privateKeyWraps: [],
      }),
    ).toEqual({ ok: false, error: "key-wrap-missing" });
    expect(
      await publishPetition(harness.context, {
        ...request,
        closesOn: "2026-13-45",
      }),
    ).toEqual({ ok: false, error: "dates-invalid" });
  });

  it("submission and withdrawal refuse unknown, closed and malformed input", async () => {
    const fake = {
      petitionId: crypto.randomUUID(),
      versionHash: petition.versionHash,
      ciphertext: new Uint8Array(100),
      ticket: {
        epochId: "x",
        salt: new Uint8Array(32),
        randomizer: new Uint8Array(32),
        signature: new Uint8Array(256),
      },
      proof: {} as never,
    };
    expect(await submitSignature(harness.context, "member", fake)).toEqual({
      ok: false,
      error: "petition-not-found",
    });
    expect(
      await submitSignature(harness.context, "member", {
        ...fake,
        petitionId: petition.petitionId,
        ciphertext: new Uint8Array(10),
      }),
    ).toEqual({ ok: false, error: "ciphertext-size" });
    const epoch = (await currentEpoch(harness.context))!;
    expect(
      await submitSignature(harness.context, "member", {
        ...fake,
        petitionId: petition.petitionId,
        ciphertext: await sealRecord(
          petition.keys.publicKey,
          { v: 1, versionHash: toHex(petition.versionHash), fields: {} },
          LABELS.sealRecord,
        ),
        ticket: { ...fake.ticket, epochId: epoch.epochId },
      }),
    ).toEqual({ ok: false, error: "ticket-invalid" });
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: fake.petitionId,
        challenge: randomBytes(32),
        proof: {} as never,
      }),
    ).toEqual({ ok: false, error: "petition-not-found" });
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge: await requestWithdrawalChallenge(harness.context),
        proof: {} as never,
      }),
    ).toEqual({ ok: false, error: "proof-invalid" });
    const signed = await withdraw(harness, other, petition);
    expect(
      await submitWithdrawal(harness.context, {
        petitionId: petition.petitionId,
        challenge: await requestWithdrawalChallenge(harness.context),
        proof: { ...signed.proof, merkleTreeRoot: "12345" },
      }),
    ).toEqual({
      ok: false,
      error: "root-unknown",
    });
  });

  it("retrieval refuses other accounts, stale numbers and unknown tokens", async () => {
    expect(await prepareExport(harness.context, other.accountId, petition.petitionId)).toEqual({
      ok: false,
      error: "not-author",
    });
    expect(await prepareExport(harness.context, author.accountId, crypto.randomUUID())).toEqual({
      ok: false,
      error: "petition-not-found",
    });
    const prepared = await prepareExport(harness.context, author.accountId, petition.petitionId);
    if (!prepared.ok) throw new Error();
    const assertFor = async (exportNo: number, who = author) =>
      harness.fakeAssertion(
        who.credentialId,
        await exportChallenge(petition.petitionId, petition.versionHash, exportNo, "full", prepared.value.nonce),
      );
    const request = {
      petitionId: petition.petitionId,
      kind: "full" as const,
      exportNo: prepared.value.exportNo,
      nonce: prepared.value.nonce,
    };
    expect(await confirmExport(harness.context, { ...request, assertion: {} })).toEqual({
      ok: false,
      error: "assertion-invalid",
    });
    expect(
      await confirmExport(harness.context, {
        ...request,
        assertion: await assertFor(1, other),
      }),
    ).toEqual({ ok: false, error: "not-author" });
    expect(
      await confirmExport(harness.context, {
        ...request,
        petitionId: crypto.randomUUID(),
        assertion: {},
      }),
    ).toEqual({ ok: false, error: "petition-not-found" });
    expect(
      await confirmExport(harness.context, {
        ...request,
        exportNo: 5,
        assertion: await assertFor(5),
      }),
    ).toEqual({ ok: false, error: "export-number-stale" });
    const valid = { ...request, assertion: await assertFor(request.exportNo) };
    const done = await confirmExport(harness.context, valid);
    if (!done.ok) throw new Error(done.error);
    expect(await confirmExport(harness.context, valid)).toEqual({ ok: false, error: "challenge-invalid" });
    expect(await fetchExport(harness.context, "nope", author.accountId)).toEqual({
      ok: false,
      error: "resume-token-invalid",
    });
    // Another account's request is answered as a wrong token, before any sealed row is read.
    const list = harness.context.storage.exportSubmissionsPage;
    let listed = 0;
    harness.context.storage.exportSubmissionsPage = (...input) => {
      listed++;
      return list(...input);
    };
    try {
      expect(await fetchExport(harness.context, done.value.resumeToken, other.accountId)).toEqual({
        ok: false,
        error: "resume-token-invalid",
      });
      expect(listed).toBe(0);
    } finally {
      harness.context.storage.exportSubmissionsPage = list;
    }
    expect((await fetchExport(harness.context, done.value.resumeToken, author.accountId)).ok).toBe(true);
    harness.clock.advanceMinutes(10 + 2 * harness.context.settings().slotMinutes);
    expect(await fetchExport(harness.context, done.value.resumeToken, author.accountId)).toEqual({
      ok: false,
      error: "resume-token-invalid",
    });
  });

  it("publishes an author-signed reviewed count", async () => {
    const nonce = await requestLifecycleNonce(harness.context, petition.petitionId);
    const input = { count: 1 };
    const withText = { count: 1, criteria: "Private explanation" };
    expect(await publishReviewedCount(harness.context, petition.petitionId, withText, nonce, {})).toEqual({
      ok: false,
      error: "invalid-count",
    });
    const challenge = await reviewedCountChallenge(petition.petitionId, petition.versionHash, input, nonce);
    expect(await publishReviewedCount(harness.context, petition.petitionId, { count: -1 }, nonce, {})).toEqual({
      ok: false,
      error: "invalid-count",
    });
    expect(await publishReviewedCount(harness.context, crypto.randomUUID(), input, nonce, {})).toEqual({
      ok: false,
      error: "petition-not-found",
    });
    expect(await publishReviewedCount(harness.context, petition.petitionId, input, nonce, {})).toEqual({
      ok: false,
      error: "assertion-invalid",
    });
    expect(
      await publishReviewedCount(
        harness.context,
        petition.petitionId,
        input,
        nonce,
        harness.fakeAssertion(other.credentialId, challenge),
      ),
    ).toEqual({
      ok: false,
      error: "not-author",
    });
    expect(
      await publishReviewedCount(
        harness.context,
        petition.petitionId,
        input,
        nonce,
        harness.fakeAssertion(author.credentialId, challenge),
      ),
    ).toEqual({ ok: true, value: undefined });
    expect(
      await publishReviewedCount(
        harness.context,
        petition.petitionId,
        input,
        nonce,
        harness.fakeAssertion(author.credentialId, challenge),
      ),
    ).toEqual({
      ok: false,
      error: "challenge-invalid",
    });
    expect((await harness.context.storage.getPetition(petition.petitionId))!.reviewedCount).toEqual({
      count: 1,
      day: harness.clock.now().toISOString().slice(0, 10),
    });
    expect(
      await transition(harness, author, { ...petition, petitionId: crypto.randomUUID() }, { kind: "close" }),
    ).toEqual({ ok: false, error: "petition-not-found" });
  });
});
