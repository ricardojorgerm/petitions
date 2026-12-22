// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, signingScope, toBase64Url, toHex } from "@petitions/crypto";
import { boundProof, sealStatement, type BoundProof } from "@petitions/core/statement";
import type { SemaphoreProof } from "@petitions/crypto/semaphore";
import { computeNullifier, verifyMembershipProof } from "@petitions/crypto/semaphore";
import { requestWithdrawalChallenge, today } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  proveWithdrawal,
  publish,
  registerMember,
  retrieve,
  sign,
  withdraw,
  type Member,
  type PublishedPetition,
  openLog,
} from "@petitions/test-helpers/integration/actors";
import { openRows, useProofCheck, type OpenRequest } from "../src/workers/render-core.ts";
import { sealSignerRecord } from "../src/protocol/record.ts";
import { openStatement } from "../src/protocol/statement.ts";
import { fakeCanvas } from "./statements.ts";

describe("withdrawal notices carry the signer's proof", () => {
  let harness: TestHarness;
  let author: Member;
  let alice: Member;
  let bob: Member;
  let petition: PublishedPetition;
  let proofChecks = 0;

  beforeAll(async () => {
    harness = await createHarness();
    author = await registerMember(harness);
    alice = await registerMember(harness);
    bob = await registerMember(harness);
    await openLog(harness); // logged, so the members count toward the floor
    petition = await publish(harness, author);
    useProofCheck(async (proof, expected) => {
      proofChecks++;
      return (await verifyMembershipProof(proof, expected)) !== undefined;
    });
  });
  afterAll(() => harness.close());

  it("applies a signer's own withdrawal and refuses one sealed without the signer's secret", async () => {
    expect((await sign(harness, alice, petition, { fullName: "Alice Lopes" })).ok).toBe(true);
    expect((await sign(harness, bob, petition, { fullName: "Bruno Costa" })).ok).toBe(true);
    const genuine = await withdraw(harness, alice, petition);
    expect(genuine.result.ok).toBe(true);
    harness.clock.advanceMinutes(24 * 60);
    expect((await withdraw(harness, alice, petition)).result.ok).toBe(true);

    // What a site that kept nullifiers seen during verification could seal: Bob's nullifier, without his secret.
    const bobNullifier = computeNullifier(bob.identitySecret, await signingScope(petition.petitionId));
    const seal = (challenge: Uint8Array, proof: SemaphoreProof) =>
      sealStatement(petition.keys.publicKey, petition.versionHash, {
        kind: "withdrawal",
        signer: "member",
        data: { challenge: toBase64Url(challenge), proof: boundProof(proof) },
      });
    const day = today(harness.context);
    const forgeries = [
      // Alice's genuine proof relabelled with Bob's nullifier.
      await seal(genuine.challenge, { ...genuine.proof, nullifier: bobNullifier }),
      // A genuine proof of Bob's, made for one request and sealed as the answer to another.
      await seal(
        randomBytes(32),
        await proveWithdrawal(harness, bob, petition, await requestWithdrawalChallenge(harness.context)),
      ),
    ];
    for (const sealedStatement of forgeries)
      await harness.context.storage.insertWithdrawalNotice({
        id: crypto.randomUUID(),
        petitionId: petition.petitionId,
        sealedStatement,
        exportNo: 1,
        receivedDay: day,
        slotNo: 0,
        slotMinutes: 15,
      });

    const rows = await retrieve(harness, author, petition);
    const open = (forged: OpenRequest["submissions"] = []) =>
      openRows(
        {
          type: "open",
          privateKey: petition.keys.privateKey.slice(),
          versionHash: petition.versionHash,
          authorEvidence: petition.authorEvidence,
          petitionId: petition.petitionId,
          guestSignatures: false,
          submissions: [
            ...rows.submissions.map((row) => ({
              ciphertext: row.ciphertext,
              sealedStatement: row.sealedStatement,
              receivedDay: row.receivedDay,
              exportNo: row.exportNo ?? rows.exportNo,
            })),
            ...forged,
          ],
          notices: rows.notices.map((row) => ({ sealedStatement: row.sealedStatement })),
          fields: petition.document.signerFields,
          locale: "pt-PT",
          messages: {},
          exportNo: rows.exportNo,
        },
        fakeCanvas,
      );

    const checked = await open();
    expect(checked.withdrawnCount).toBe(1);
    expect(checked.uncheckedNotices).toBe(2);
    // Alice's first notice, both forgeries and Alice's withdrawn row are checked; her second notice repeats a
    // verified withdrawal, and Bob's row, which nothing withdraws, is not checked.
    expect(proofChecks).toBe(4);

    // Signature statements the site could seal from what it saw, naming the withdrawn Alice: her genuine proof on
    // another row, or Bob's relabelled with her nullifier.
    const aliceNullifier = computeNullifier(alice.identitySecret, await signingScope(petition.petitionId));
    const statements = await Promise.all(
      rows.submissions.map((row) =>
        openStatement(petition.keys.privateKey, petition.versionHash, row.sealedStatement, "signature"),
      ),
    );
    const signedBy = (nullifier: string) => {
      const found = statements.find(
        (statement) =>
          typeof statement === "object" &&
          statement.signer === "member" &&
          statement.data.proof.nullifier === nullifier,
      );
      if (typeof found !== "object" || found.signer !== "member") throw new Error("expected a member's statement");
      return found.data;
    };
    const alices = signedBy(aliceNullifier);
    const forgedRow = async (proof: BoundProof, ticketToken = alices.ticketToken) => {
      const record = await sealSignerRecord(petition.keys.publicKey, petition.versionHash, { fullName: "Carla Dias" });
      const ciphertextHash = toHex(record.ciphertextHash);
      return {
        ciphertext: record.ciphertext,
        sealedStatement: await sealStatement(petition.keys.publicKey, petition.versionHash, {
          kind: "signature",
          signer: "member",
          data: { ciphertextHash, ticketToken, proof },
        }),
        receivedDay: day,
        exportNo: 1,
      };
    };
    const forged = [
      await forgedRow(alices.proof),
      await forgedRow({ ...signedBy(bobNullifier).proof, nullifier: aliceNullifier }),
      await forgedRow({ ...alices.proof, merkleTreeRoot: "1" }),
      await forgedRow(alices.proof, toBase64Url(randomBytes(32))),
    ];
    const refused = await open(forged);
    expect(refused.setAside.map((row) => row.reason)).toEqual(forged.map(() => "malformed"));
  });
});
