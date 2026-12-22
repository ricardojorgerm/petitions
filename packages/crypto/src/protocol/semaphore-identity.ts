// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Semaphore identity operations, proof shape checks and group migration signatures without the prover. */
export {
  buildGroup,
  computeNullifier,
  DEFAULT_TREE_DEPTH,
  groupRoot,
  identityCommitment,
  identityFromSecret,
  isIdentityCommitment,
  isSemaphoreProof,
  treeRoot,
  type SemaphoreProof,
} from "@petitions/sealed-forms/unique/identity";
export { migrationMessage, signMigration, verifyMigration, type MigrationSignature } from "./group-migration.ts";
