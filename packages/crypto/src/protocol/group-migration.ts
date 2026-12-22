// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The group migration signature: an identity's EdDSA-Poseidon signature moving its entry into a renewed generation. */
import { Identity } from "@semaphore-protocol/identity";
import { identityFromSecret, isIdentityCommitment } from "@petitions/sealed-forms/unique/identity";
import { bytesToBigInt, labelledHash } from "@petitions/sealed-forms/primitives";
import { LABELS } from "./labels.ts";

/** An identity's own signature (EdDSA-Poseidon) moving its entry into a renewed group. Decimal strings. */
export interface MigrationSignature {
  publicKey: [string, string];
  signature: { R8: [string, string]; S: string };
}

/** `H(L(group-migrate) ‖ commitment ‖ groupId)`, reduced into the field for EdDSA-Poseidon. */
export async function migrationMessage(commitment: string, groupId: string): Promise<bigint> {
  return bytesToBigInt(await labelledHash(LABELS.groupMigrate, commitment, groupId)) >> 8n;
}

/** Signs the move of this identity's commitment into `groupId`: proof that the identity is held. */
export async function signMigration(identitySecret: Uint8Array, groupId: string): Promise<MigrationSignature> {
  const identity = identityFromSecret(identitySecret);
  const signature = identity.signMessage(await migrationMessage(identity.commitment.toString(), groupId));
  return {
    publicKey: [identity.publicKey[0].toString(), identity.publicKey[1].toString()],
    signature: { R8: [signature.R8[0].toString(), signature.R8[1].toString()], S: signature.S.toString() },
  };
}

/** The public key derives to the commitment, and it signed the move into this group. */
export async function verifyMigration(
  commitment: string,
  groupId: string,
  migration: MigrationSignature,
): Promise<boolean> {
  // Each number is a nonzero field element in its one decimal spelling, the commitment's own rule: a second
  // spelling or an unreduced coordinate would verify too, and a negative S never ends the point multiplication.
  const { publicKey: key, signature } = migration;
  if (![...key, ...signature.R8, signature.S].every(isIdentityCommitment)) return false;
  const publicKey: [bigint, bigint] = [BigInt(key[0]), BigInt(key[1])];
  if (Identity.generateCommitment(publicKey).toString() !== commitment) return false;
  const R8: [bigint, bigint] = [BigInt(signature.R8[0]), BigInt(signature.R8[1])];
  return Identity.verifySignature(
    await migrationMessage(commitment, groupId),
    { R8, S: BigInt(signature.S) },
    publicKey,
  );
}
