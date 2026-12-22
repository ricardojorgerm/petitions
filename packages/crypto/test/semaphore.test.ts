// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { bytesToBigInt, randomBytes, signingMessage, signingScope, withdrawalMessage } from "../src/index.ts";
import { semaphoreArtifactPaths } from "../src/primitives/artifacts.ts";
import {
  computeNullifier,
  createMembershipProof,
  groupRoot,
  identityCommitment,
  isIdentityCommitment,
  isSemaphoreProof,
  verifyMembershipProof,
  DEFAULT_TREE_DEPTH,
} from "../src/protocol/semaphore.ts";

import { signMigration, verifyMigration, type MigrationSignature } from "../src/protocol/semaphore-identity.ts";

const depth = DEFAULT_TREE_DEPTH;
const artifacts = semaphoreArtifactPaths(depth);

describe("Semaphore v4 membership proofs", () => {
  const secret = randomBytes(32);
  const commitments = [
    ...Array.from({ length: 4 }, () => identityCommitment(randomBytes(32))),
    identityCommitment(secret),
  ];

  it("rejects malformed migration keys without raising a parsing exception", async () => {
    const signature = await signMigration(secret, "members-2");
    expect(
      await verifyMigration(identityCommitment(secret), "members-2", {
        ...signature,
        publicKey: ["not-a-number", signature.publicKey[1]],
      }),
    ).toBe(false);
  });

  it("accepts a migration only in its one decimal spelling, reduced, with a non-negative S", async () => {
    const commitment = identityCommitment(secret);
    const signature = await signMigration(secret, "members-2");
    expect(await verifyMigration(commitment, "members-2", signature)).toBe(true);
    // Another identity's commitment: the key does not derive to it.
    expect(await verifyMigration(identityCommitment(randomBytes(32)), "members-2", signature)).toBe(false);
    const fieldOrder = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
    const [x, y] = signature.publicKey;
    const [r8x, r8y] = signature.signature.R8;
    for (const changed of [
      { ...signature, publicKey: [(BigInt(x) + fieldOrder).toString(), y] },
      { ...signature, publicKey: [`0${x}`, y] },
      { ...signature, signature: { ...signature.signature, R8: [r8x, (BigInt(r8y) + fieldOrder).toString()] } },
      { ...signature, signature: { ...signature.signature, S: `0${signature.signature.S}` } },
      { ...signature, signature: { ...signature.signature, S: "-1" } },
    ] satisfies MigrationSignature[])
      expect(await verifyMigration(commitment, "members-2", changed)).toBe(false);
  }, 10_000);

  it("proves, verifies and keeps the nullifier stable per petition scope", async () => {
    const scope = await signingScope("petition-1");
    const message = await signingMessage(new Uint8Array(32), new Uint8Array(32), new Uint8Array(32));
    const proof = await createMembershipProof({
      identitySecret: secret,
      commitments,
      message,
      scope,
      treeDepth: depth,
      artifacts,
    });
    expect(isSemaphoreProof(proof)).toBe(true);
    expect(proof.merkleTreeRoot).toBe(groupRoot(commitments));
    const nullifier = await verifyMembershipProof(proof, {
      message,
      scope,
      treeDepth: depth,
    });
    expect(nullifier).toBe(proof.nullifier);
    expect(computeNullifier(secret, scope)).toBe(proof.nullifier);

    // The caller changes its proof while it is verified: the nullifier returned is the one that was checked.
    const held = { ...proof };
    const pending = verifyMembershipProof(held, { message, scope, treeDepth: depth });
    held.nullifier = "1";
    expect(await pending).toBe(proof.nullifier);

    // Same identity, same petition, a withdrawal message: same nullifier.
    const withdraw = await withdrawalMessage("petition-1", new Uint8Array(32), randomBytes(32));
    const withdrawalProof = await createMembershipProof({
      identitySecret: secret,
      commitments,
      message: withdraw,
      scope,
      treeDepth: depth,
      artifacts,
    });
    expect(withdrawalProof.nullifier).toBe(proof.nullifier);

    // A signing proof is not accepted as a withdrawal (different message), nor for another scope or depth.
    expect(
      await verifyMembershipProof(proof, {
        message: withdraw,
        scope,
        treeDepth: depth,
      }),
    ).toBeUndefined();
    expect(
      await verifyMembershipProof(proof, {
        message,
        scope: await signingScope("petition-2"),
        treeDepth: depth,
      }),
    ).toBeUndefined();
    expect(await verifyMembershipProof(proof, { message, scope, treeDepth: 10 })).toBeUndefined();
    const forged = {
      ...proof,
      nullifier: (BigInt(proof.nullifier) + 1n).toString(),
    };
    expect(await verifyMembershipProof(forged, { message, scope, treeDepth: depth })).toBeUndefined();
    // The same field element written with leading zeros is another string, so it is refused:
    // quotas and duplicate checks key on the nullifier's text.
    for (const field of ["nullifier", "merkleTreeRoot"] as const) {
      const padded = { ...proof, [field]: `0${proof[field]}` };
      expect(isSemaphoreProof(padded)).toBe(false);
      expect(await verifyMembershipProof(padded, { message, scope, treeDepth: depth })).toBeUndefined();
    }
    const paddedPoints = { ...proof, points: proof.points.map((point) => `0${point}`) as typeof proof.points };
    expect(await verifyMembershipProof(paddedPoints, { message, scope, treeDepth: depth })).toBeUndefined();
    const broken = {
      ...proof,
      points: proof.points.map(() => "x") as typeof proof.points,
    };
    expect(await verifyMembershipProof(broken, { message, scope, treeDepth: depth })).toBeUndefined();
    // A depth the verifier has no key for makes it throw: the answer is still "not valid", never an error.
    expect(
      await verifyMembershipProof({ ...proof, merkleTreeDepth: 33 }, { message, scope, treeDepth: 33 }),
    ).toBeUndefined();

    // Another petition: unlinkable nullifier.
    const otherScope = await signingScope("petition-2");
    const otherProof = await createMembershipProof({
      identitySecret: secret,
      commitments,
      message,
      scope: otherScope,
      treeDepth: depth,
      artifacts,
    });
    expect(otherProof.nullifier).not.toBe(proof.nullifier);
  });

  it("refuses non-members and malformed proofs", async () => {
    await expect(
      createMembershipProof({
        identitySecret: randomBytes(32),
        commitments,
        message: new Uint8Array(32),
        scope: new Uint8Array(32),
        treeDepth: depth,
        artifacts,
      }),
    ).rejects.toThrow(/not a member/);
    // A commitment is a nonzero field element in its one spelling.
    const order = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
    expect(isIdentityCommitment(identityCommitment(randomBytes(32)))).toBe(true);
    expect(isIdentityCommitment((order - 1n).toString())).toBe(true);
    for (const outside of ["0", "05", order.toString(), (order + 5n).toString(), "1".repeat(80), "x"])
      expect(isIdentityCommitment(outside)).toBe(false);
    expect(isSemaphoreProof(null)).toBe(false);
    expect(isSemaphoreProof({ merkleTreeDepth: 20 })).toBe(false);
    expect(groupRoot([])).toBe("0");
    expect(bytesToBigInt(Uint8Array.of(1, 0))).toBe(256n);
  });
});

describe("proof verification errors", () => {
  it("returns undefined when the verifier throws", async () => {
    const scope = new Uint8Array(32);
    const message = new Uint8Array(32);
    const proof = {
      merkleTreeDepth: depth,
      merkleTreeRoot: "abc",
      nullifier: "1",
      message: bytesToBigInt(message).toString(),
      scope: bytesToBigInt(scope).toString(),
      points: ["1", "2", "3", "4", "5", "6", "7", "8"] as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ],
    };
    expect(await verifyMembershipProof(proof, { message, scope, treeDepth: depth })).toBeUndefined();
  });
});
