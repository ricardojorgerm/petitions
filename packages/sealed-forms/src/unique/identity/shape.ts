// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The shape of a Semaphore proof received over the network, checked without loading snarkjs, and the types the
 * unique-answer modules share.
 */
import type { Secret } from "../../primitives/secret.ts";

/** Wire shape of a Semaphore v4 proof (all numbers as decimal strings). */
export interface SemaphoreProof {
  merkleTreeDepth: number;
  merkleTreeRoot: string;
  message: string;
  nullifier: string;
  scope: string;
  points: [string, string, string, string, string, string, string, string];
}

/**
 * A Semaphore nullifier. A suggested handling: keep it in clear only in memory during verification and in the form
 * creator's browser.
 */
export type Nullifier = Secret<string>;

/**
 * One spelling per number: no leading zeros, at most 78 digits. The verifier reads "07" as 7, and duplicate checks
 * compare the text.
 */
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]{0,77})$/;

export function isSemaphoreProof(value: unknown): value is SemaphoreProof {
  if (typeof value !== "object" || value === null) return false;
  const proof = value as Record<string, unknown>;
  const isDecimal = (item: unknown): boolean => typeof item === "string" && CANONICAL_DECIMAL.test(item);
  return (
    typeof proof["merkleTreeDepth"] === "number" &&
    isDecimal(proof["merkleTreeRoot"]) &&
    isDecimal(proof["nullifier"]) &&
    isDecimal(proof["message"]) &&
    isDecimal(proof["scope"]) &&
    Array.isArray(proof["points"]) &&
    hasEightPoints(proof["points"], isDecimal)
  );
}

/** Eight items, each read by its index: `every` skips a missing one, so a sparse array would pass it. */
function hasEightPoints(points: readonly unknown[], isPoint: (item: unknown) => boolean): boolean {
  if (points.length !== 8) return false;
  for (let index = 0; index < 8; index++) if (!isPoint(points[index])) return false;
  return true;
}
