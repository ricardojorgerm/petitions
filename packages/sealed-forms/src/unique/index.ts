// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The unique-answer entry: making and verifying a proof that the respondent is one of a group. It loads snarkjs. */
export {
  createMembershipProof,
  verifyMembershipProof,
  type ProofArtifacts,
  type ProofExpectations,
  type ProofRequest,
} from "./proof.ts";
