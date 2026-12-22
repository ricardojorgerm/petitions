// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Semaphore v4 proofs. Message and scope are 32-byte labelled hashes passed as integers, which Semaphore reduces into
 * the SNARK field. The tree depth is fixed, so a proof does not reveal the group size. This module pulls in snarkjs.
 */
import { generateProof, verifyProof } from "@semaphore-protocol/proof";
import { asSecret } from "../primitives/secret.ts";
import { bytesToBigInt } from "../primitives/encoding.ts";
import { buildGroup, identityFromSecret } from "./identity/identity.ts";
import { isSemaphoreProof, type Nullifier, type SemaphoreProof } from "./identity/shape.ts";

export interface ProofArtifacts {
  wasm: string;
  zkey: string;
}

export interface ProofRequest {
  identitySecret: Uint8Array;
  commitments: readonly string[];
  message: Uint8Array;
  scope: Uint8Array;
  treeDepth: number;
  artifacts: ProofArtifacts;
}

/** A proof that `identitySecret`'s commitment is in `commitments`; throws when it is not. */
export async function createMembershipProof(request: ProofRequest): Promise<SemaphoreProof> {
  const identity = identityFromSecret(request.identitySecret);
  const group = buildGroup(request.commitments);
  if (group.indexOf(identity.commitment) < 0) throw new Error("identity is not a member of this group");
  const proof = await generateProof(
    identity,
    group,
    bytesToBigInt(request.message),
    bytesToBigInt(request.scope),
    request.treeDepth,
    request.artifacts,
  );
  return proof as SemaphoreProof;
}

export interface ProofExpectations {
  message: Uint8Array;
  scope: Uint8Array;
  treeDepth: number;
}

/**
 * Checks that the proof is for exactly this message and scope at the fixed depth, and verifies it; the caller checks
 * `merkleTreeRoot` against published roots. Returns the nullifier, a secret, in its only spelling, so callers key on
 * it.
 */
export async function verifyMembershipProof(
  proof: SemaphoreProof,
  expected: ProofExpectations,
): Promise<Nullifier | undefined> {
  if (!isSemaphoreProof(proof)) return undefined;
  // A copy taken now: the caller's proof may change while it is verified, and the nullifier returned is the one
  // that was checked.
  const checked: SemaphoreProof = { ...proof, points: [...proof.points] as SemaphoreProof["points"] };
  if (checked.merkleTreeDepth !== expected.treeDepth) return undefined;
  if (checked.message !== bytesToBigInt(expected.message).toString()) return undefined;
  if (checked.scope !== bytesToBigInt(expected.scope).toString()) return undefined;
  try {
    return (await verifyProof(checked as Parameters<typeof verifyProof>[0])) ? asSecret(checked.nullifier) : undefined;
  } catch {
    return undefined;
  }
}
