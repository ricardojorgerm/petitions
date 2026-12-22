// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Semaphore v4 proofs, which live in @petitions/sealed-forms/unique, with everything
 * semaphore-identity.ts names. This module pulls in snarkjs; browsers import it only
 * inside the prover Web Worker, lazily.
 */
export {
  createMembershipProof,
  verifyMembershipProof,
  type ProofArtifacts,
  type ProofExpectations,
  type ProofRequest,
} from "@petitions/sealed-forms/unique";
export * from "./semaphore-identity.ts";
