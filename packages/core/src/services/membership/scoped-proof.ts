// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * An anonymous membership proof for one scope and message: the check every anonymous request that proves
 * membership makes (the weekly allowance, a report, a signature, a withdrawal).
 * A slot is one of the few scopes an account may prove for in a period; the proof's tag, the same for every
 * proof the account makes in that scope, says whether the slot was used, and names nothing else.
 */
import { sha256, utf8, type Nullifier } from "@petitions/crypto/primitives";
import { isSemaphoreProof, verifyMembershipProof } from "@petitions/crypto/semaphore";
import type { CoreContext } from "../../context.ts";
import type { GroupRootRow } from "../../rows.ts";
import { err, ok, type Result } from "../../result.ts";
import { checkRoot, type RootError } from "./groups.ts";

export type ScopedProofError = "proof-invalid" | RootError;

/** Whether `slot` is one of `count` slots, as a request sent it. */
export function isSlot(slot: unknown, count: number): slot is number {
  return Number.isInteger(slot) && (slot as number) >= 0 && (slot as number) < count;
}

/**
 * Checks the proof's shape, that its root is one `group` accepts, and that it is for exactly this scope and
 * message at the site's depth. Returns the root's row (a signature waits until it is public) and the
 * proof's tag, a secret: a caller that keeps it keeps its hash only.
 */
export async function verifyScopedProof(
  context: CoreContext,
  group: string,
  proof: unknown,
  expected: { scope: Uint8Array; message: Uint8Array },
): Promise<Result<{ root: GroupRootRow; tag: Nullifier }, ScopedProofError>> {
  if (!isSemaphoreProof(proof)) return err("proof-invalid");
  const root = await checkRoot(context, group, proof.merkleTreeRoot);
  if (!root.ok) return root;
  const tag = await verifyProof(context, proof, expected);
  if (tag === undefined) return err("proof-invalid");
  return ok({ root: root.value, tag });
}

/** The proof's tag when it is a proof for exactly this scope and message at the site's depth, over any root. */
export async function verifyProof(
  context: Pick<CoreContext, "config">,
  proof: unknown,
  expected: { scope: Uint8Array; message: Uint8Array },
): Promise<Nullifier | undefined> {
  if (!isSemaphoreProof(proof)) return undefined;
  return verifyMembershipProof(proof, { ...expected, treeDepth: context.config.treeDepth });
}

/**
 * What is kept of a slot's tag: its hash, which answers "was this slot used?" and nothing more. Taken from the
 * tag the proof states, before the proof is checked, so a used slot is refused without paying for the check; a
 * proof that then passes has exactly this tag. Undefined for a malformed proof.
 */
export async function statedTagHash(proof: unknown): Promise<Uint8Array | undefined> {
  return isSemaphoreProof(proof) ? sha256(utf8(proof.nullifier)) : undefined;
}
