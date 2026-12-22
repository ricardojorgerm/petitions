// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** An in-memory list store for tests: what it holds by name, a switch that makes it unreachable, and one that stalls it. */
import { Busy, type SharedFiles } from "@petitions/core";

export function memorySharedFiles() {
  const objects = new Map<string, Uint8Array>();
  let stalled: Promise<void> | undefined;
  const files = {
    objects,
    reachable: true,
    /** Puts waiting while the store is stalled. */
    waiting: 0,
    /** Stalls every put until the answer is called: each then stores its bytes. */
    stall(): () => void {
      let resume = () => {};
      stalled = new Promise((resolve) => (resume = resolve));
      return () => {
        stalled = undefined;
        resume();
      };
    },
    async put(name: string, bytes: Uint8Array) {
      if (!files.reachable) throw new Busy("the test store is unreachable");
      if (stalled) {
        files.waiting++;
        await stalled;
        files.waiting--;
      }
      objects.set(name, bytes.slice());
    },
    async get(name: string) {
      if (!files.reachable) throw new Busy("the test store is unreachable");
      const bytes = objects.get(name);
      return bytes && new Blob([new Uint8Array(bytes)]).stream();
    },
    async delete(name: string) {
      if (!files.reachable) throw new Busy("the test store is unreachable");
      objects.delete(name);
    },
  };
  return files satisfies SharedFiles;
}
