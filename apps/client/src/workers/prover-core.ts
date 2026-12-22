// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Prover requests handled off the main thread: identity commitments, the author's nullifier, membership proofs and
 * renewal.
 */
import {
  computeNullifier,
  createMembershipProof,
  groupRoot,
  identityCommitment,
  signMigration,
  type MigrationSignature,
  type SemaphoreProof,
} from "@petitions/crypto/semaphore";

import type { Handlers } from "./messaging.ts";
import { verifiedArtifact } from "./verified-artifacts.ts";

/** What the prover worker does: each operation's request fields and its answer. */
export interface ProverOperations {
  commitment: { request: { identitySecret: Uint8Array }; result: { commitment: string } };
  nullifier: { request: { identitySecret: Uint8Array; scope: Uint8Array }; result: { nullifier: string } };
  prove: {
    request: {
      identitySecret: Uint8Array;
      commitments: string[];
      message: Uint8Array;
      scope: Uint8Array;
      treeDepth: number;
      artifacts: { wasm: string; zkey: string };
    };
    result: { proof: SemaphoreProof };
  };
  root: { request: { commitments: string[] }; result: { root: string } };
  migration: { request: { identitySecret: Uint8Array; groupId: string }; result: { migration: MigrationSignature } };
}

export const proverHandlers: Handlers<ProverOperations> = {
  commitment: (request) => ({ commitment: identityCommitment(request.identitySecret) }),
  nullifier: (request) => ({ nullifier: computeNullifier(request.identitySecret, request.scope) }),
  prove: async (request) => ({
    proof: await createMembershipProof({
      ...request,
      artifacts: {
        wasm: await verifiedArtifact(request.artifacts.wasm, "wasm"),
        zkey: await verifiedArtifact(request.artifacts.zkey, "zkey"),
      },
    }),
  }),
  root: (request) => ({ root: groupRoot(request.commitments) }),
  migration: async (request) => ({ migration: await signMigration(request.identitySecret, request.groupId) }),
};
