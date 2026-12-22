// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The work that would hold the server's thread for long, done on its one worker thread (heavy-jobs.ts). */
import { Group } from "@semaphore-protocol/group";
import type { HeavyJobs } from "./heavy-jobs.ts";
import { offThread } from "./off-thread.ts";

/** The jobs that may wait their turn; beyond it a job is refused at once (busy), not held in a queue. */
const MAX_WAITING = 8;

/** A leaf hashes in about 0.12 ms: a build gets a minute, and 1 ms for each leaf. */
const buildDeadlineMilliseconds = (leaves: number) => 60_000 + leaves;

export const heavyWork = offThread<HeavyJobs>(new URL("./heavy-jobs.ts", import.meta.url), MAX_WAITING);

/** A tree from the text the tree library writes. */
export const readTree = (text: string): Group => Group.import(text);

/** A group's tree from every leaf, hashed off this thread; its root is the caller's to check. */
export async function buildTreeOffThread(leaves: readonly string[]): Promise<Group> {
  return readTree(await heavyWork.run("buildTree", leaves, buildDeadlineMilliseconds(leaves.length)));
}
