// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Silence of another node or of the journal: how long one may take, and the pause of a node that fails to answer. */
import { ScratchBusy } from "./layout.ts";

/** How long a node has to answer for a copy, or its own journal to sync, before it counts as silent. */
export const SILENT_AFTER_MS = 3_000;

/** A node, or the journal, that did not answer at all: busy for the caller, and counted by the breaker. */
export class ScratchSilent extends ScratchBusy {}

export const unanswered = (message: string, cause?: unknown) => new ScratchSilent(message, { cause });

/** `work`'s answer, or `ScratchSilent` once `signal` aborts: what hangs never holds its caller. */
export function unlessSilent<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(unanswered("the scratch node is silent")), { once: true });
    work.then(resolve, reject);
  });
}

/**
 * A breaker for one other node: it runs the node's calls and, after three silences in a row, pauses the node for 5
 * seconds, throwing `ScratchBusy` without calling `work`; then one call probes it.
 */
export function nodeBreaker() {
  const state = { count: 0, retryAt: 0, probing: false };
  return async <T>(work: () => Promise<T>): Promise<T> => {
    const probe = state.retryAt !== 0;
    if (probe) {
      if (state.probing || performance.now() < state.retryAt)
        throw new ScratchBusy("scratch node is temporarily paused");
      state.probing = true;
    }
    try {
      const value = await work();
      if (probe || !state.retryAt) {
        state.count = 0;
        state.retryAt = 0;
      }
      return value;
    } catch (error) {
      if (error instanceof ScratchSilent) {
        if (probe || (!state.retryAt && ++state.count >= 3)) state.retryAt = performance.now() + 5_000;
      } else if (probe) {
        // The node answered: a refusal belongs to the shard.
        state.count = 0;
        state.retryAt = 0;
      }
      throw error;
    } finally {
      if (probe) state.probing = false;
    }
  };
}
