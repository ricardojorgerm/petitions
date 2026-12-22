// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ciphertextHash, fromHex, publishChallenge, sha256, toHex } from "@petitions/crypto";
import { publishPetition, type Storage } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { preparePublish, registerMember, type Member } from "@petitions/test-helpers/integration/actors";

/** Holds each transaction until `parties` have reached one, so every early lookup runs before any commit. */
function meetingAtTheTransaction(storage: Storage, parties: number): Storage {
  let arrived = 0;
  let release = () => {};
  const allArrived = new Promise<void>((resolve) => (release = resolve));
  return {
    ...storage,
    async transaction(work) {
      if (++arrived === parties) release();
      await allArrived;
      return storage.transaction(work);
    },
  };
}

describe("publication retries: the same signed publication, answered once", () => {
  let harness: TestHarness;
  let author: Member;

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
  });
  afterAll(() => harness.close());

  it("refuses a document whose petition key is another spelling of its bytes or no sealing key, as invalid", async () => {
    const { request } = await preparePublish(harness, author);
    const key = request.document.petitionPublicKey;
    for (const petitionPublicKey of [`${key}=`, key.slice(0, -4)]) {
      const document = { ...request.document, petitionPublicKey };
      expect(await publishPetition(harness.context, { ...request, document })).toEqual({
        ok: false,
        error: "document-invalid",
      });
    }
  });

  it("a fresh assertion over the same document and record but other metadata is a different publication", async () => {
    const prepared = await preparePublish(harness, author, { slug: "metadados" });
    expect(await publishPetition(harness.context, prepared.request)).toMatchObject({ ok: true });

    const { document, versionHash } = prepared.petition;
    const statement = prepared.request.authorStatement;
    const otherStatement = statement.map((byte, index) => (index === statement.length - 1 ? byte ^ 1 : byte));
    const challenge = await publishChallenge(
      versionHash,
      fromHex(document.undertaking.textHash),
      await ciphertextHash(prepared.request.authorCiphertext),
      await sha256(otherStatement),
    );
    const resigned = {
      ...prepared.request,
      authorStatement: otherStatement,
      assertion: harness.fakeAssertion(author.credentialId, challenge),
    };
    expect(await publishPetition(harness.context, resigned)).toEqual({
      ok: false,
      error: "already-published-differently",
    });

    const stored = await harness.context.storage.getPetitionVersion(document.petitionId);
    expect(JSON.parse(stored!.publishEvidence)).toMatchObject({
      authorStatementHash: toHex(await sha256(prepared.request.authorStatement)),
    });
  });

  it("two identical publications at once both succeed, with one author submission", async () => {
    const prepared = await preparePublish(harness, author, { slug: "em-simultaneo" });
    const context = { ...harness.context, storage: meetingAtTheTransaction(harness.context.storage, 2) };
    const [first, second] = await Promise.all([
      publishPetition(context, prepared.request),
      publishPetition(context, prepared.request),
    ]);
    expect(first).toMatchObject({ ok: true, value: { slug: "em-simultaneo" } });
    expect(second).toEqual(first);
    expect(await harness.database.countSubmissions(prepared.petition.petitionId)).toBe(1);
  });
});
