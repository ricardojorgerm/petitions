// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { Busy } from "./errors.ts";

/** Runs `work` when its turn comes. Refuses with `Busy` if full or aborted before work starts. */
export type InTurn = <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

/**
 * Work taken `atOnce` at a time: `maxWaiting` more wait their turn in the order they came, and one beyond that is
 * refused at once, not held in a queue.
 */
export function inTurns(atOnce: number, maxWaiting: number): InTurn {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (work, signal) => {
    if (signal?.aborted) throw new Busy();
    if (running < atOnce) running++;
    else {
      if (waiting.length >= maxWaiting) throw new Busy();
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          waiting.splice(waiting.indexOf(admit), 1);
          reject(new Busy());
        };
        waiting.push(admit);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      // The signal may have fired between the handoff and this continuation.
      if (signal?.aborted) throw new Busy();
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
