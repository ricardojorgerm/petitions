// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Semaphore v4 identities, commitments, nullifiers and group roots: the parts that need no prover. */
import { Group } from "@semaphore-protocol/group";
import { Identity } from "@semaphore-protocol/identity";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { poseidon2 } from "poseidon-lite";
import { bytesToBigInt } from "../../primitives/encoding.ts";
import { asSecret } from "../../primitives/secret.ts";
import type { Nullifier } from "./shape.ts";

export const DEFAULT_TREE_DEPTH = 24;

/** Semaphore's own reduction of message and scope into the field: keccak256(be32(x)) >> 8. */
function semaphoreHash(value: bigint): bigint {
  const bytes = new Uint8Array(32);
  let remaining = value;
  for (let index = 31; index >= 0; index--) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytesToBigInt(keccak_256(bytes)) >> 8n;
}

/** The nullifier a proof for `scope` would carry, computed without proving, for a respondent who needs no proof. */
export function computeNullifier(identitySecret: Uint8Array, scope: Uint8Array): Nullifier {
  const identity = identityFromSecret(identitySecret);
  return asSecret(poseidon2([semaphoreHash(bytesToBigInt(scope)), identity.secretScalar]).toString());
}

/** The order of the proof system's scalar field (BN254): commitments are numbers below it. */
const FIELD_ORDER = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/**
 * A commitment as a group stores it: a nonzero field element in its one decimal spelling. A number at or
 * above the field's order is the same element as a smaller one, and would enter a group as a second leaf.
 */
export function isIdentityCommitment(text: string): boolean {
  return /^[1-9][0-9]{0,76}$/.test(text) && BigInt(text) < FIELD_ORDER;
}

export function identityFromSecret(identitySecret: Uint8Array): Identity {
  return new Identity(identitySecret);
}

export function identityCommitment(identitySecret: Uint8Array): string {
  return identityFromSecret(identitySecret).commitment.toString();
}

export function buildGroup(commitments: readonly string[]): Group {
  return new Group(commitments.map((commitment) => BigInt(commitment)));
}

/** A group's root as the protocol spells it: "0" for the empty group. */
export function treeRoot(group: Group): string {
  return group.size === 0 ? "0" : group.root.toString();
}

export function groupRoot(commitments: readonly string[]): string {
  return treeRoot(buildGroup(commitments));
}
