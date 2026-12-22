// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The signing, withdrawal and report proofs a browser's prover makes, for tests. */
import { reportMessage, reportScope, signingMessage, signingScope, withdrawalMessage } from "@petitions/crypto";
import { createMembershipProof, type ProofArtifacts, type SemaphoreProof } from "@petitions/crypto/semaphore";

export interface ProverInput {
  identitySecret: Uint8Array;
  commitments: readonly string[];
  treeDepth: number;
  artifacts: ProofArtifacts;
}

export async function buildSigningProof(
  prover: ProverInput,
  petitionId: string,
  versionHash: Uint8Array,
  ciphertextHash: Uint8Array,
  token: Uint8Array,
): Promise<SemaphoreProof> {
  return createMembershipProof({
    identitySecret: prover.identitySecret,
    commitments: prover.commitments,
    treeDepth: prover.treeDepth,
    artifacts: prover.artifacts,
    message: await signingMessage(versionHash, ciphertextHash, token),
    scope: await signingScope(petitionId),
  });
}

export async function buildWithdrawalProof(
  prover: ProverInput,
  petitionId: string,
  versionHash: Uint8Array,
  challenge: Uint8Array,
): Promise<SemaphoreProof> {
  return createMembershipProof({
    identitySecret: prover.identitySecret,
    commitments: prover.commitments,
    treeDepth: prover.treeDepth,
    artifacts: prover.artifacts,
    message: await withdrawalMessage(petitionId, versionHash, challenge),
    scope: await signingScope(petitionId),
  });
}

/** A report's proof: one of the account's report slots for `day`, bound to the report and a challenge. */
export async function buildReportProof(
  prover: ProverInput,
  report: { slug: string; reason: string; details: string; day: string; slot: number },
  challenge: Uint8Array,
): Promise<SemaphoreProof> {
  return createMembershipProof({
    identitySecret: prover.identitySecret,
    commitments: prover.commitments,
    treeDepth: prover.treeDepth,
    artifacts: prover.artifacts,
    message: await reportMessage(report.slug, report.reason, report.details, challenge),
    scope: await reportScope(report.day, report.slot),
  });
}
