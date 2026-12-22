// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Client for the prover worker, with a time-based progress estimate
 * (snarkjs reports none). Every browser with WebAuthn Level 2 has Web Workers.
 */
import type { MigrationSignature, SemaphoreProof } from "@petitions/crypto/semaphore-identity";
import type { ProverOperations } from "../../workers/prover-core.ts";
import { operationWorker } from "../../workers/messaging.ts";
import { loadedPageData } from "../site/page.ts";

const client = operationWorker<ProverOperations>(() => loadedPageData()?.prover, "prover");

export async function commitmentFor(identitySecret: Uint8Array): Promise<string> {
  return (await client.call({ type: "commitment", identitySecret })).commitment;
}

export async function nullifierFor(identitySecret: Uint8Array, scope: Uint8Array): Promise<string> {
  return (await client.call({ type: "nullifier", identitySecret, scope })).nullifier;
}

/** The identity's signature moving its entry into a renewed group. */
export async function signMigrationFor(identitySecret: Uint8Array, groupId: string): Promise<MigrationSignature> {
  return (await client.call({ type: "migration", identitySecret, groupId })).migration;
}

/** Runs a proof, calling `onProgress` with an estimate (0–99) until it finishes. */
export async function prove(
  request: ProverOperations["prove"]["request"],
  onProgress: (percent: number) => void,
  expectedMilliseconds = 6000,
): Promise<SemaphoreProof> {
  const started = performance.now();
  const timer = setInterval(() => {
    const elapsed = performance.now() - started;
    onProgress(Math.min(99, 100 * (1 - Math.exp(-elapsed / expectedMilliseconds))));
  }, 200);
  try {
    const result = await client.call({ type: "prove", ...request });
    onProgress(100);
    return result.proof;
  } finally {
    clearInterval(timer);
  }
}

/** The root of a list of leaves, computed in the prover worker (a large group takes a while). */
export async function rootOf(commitments: string[]): Promise<string> {
  return (await client.call({ type: "root", commitments })).root;
}
