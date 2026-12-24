// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The lock that keeps an operator's command and the nodes' steps apart. */
import type { Sql } from "../../connection.ts";
import { ScratchFenced } from "../layout.ts";
import { whileSessionLocked } from "../../storage.ts";

/** Called after each step of a change that left something durable, so a caller can report it, or a test stop there. */
export type StepCallback = () => void | Promise<void>;

/**
 * Runs a node's step unless an operator's command is changing the nodes; nothing is answered then. Steps of several
 * nodes run side by side: each changes main only by updates that hold while main names the owner and epoch it read.
 */
export const whenNoCommandRuns = <T>(main: Sql, step: () => Promise<T>): Promise<{ value: T } | undefined> =>
  whileSessionLocked(main, { name: "scratch-handoff", hold: "shared" }, async () => ({ value: await step() }));

/** Runs an operator's command on the nodes alone: refused while a node's step or another command runs. */
export async function underTransitionLock<T>(main: Sql, change: () => Promise<T>): Promise<T> {
  const lock = { name: "scratch-handoff", hold: "alone" } as const;
  const done = await whileSessionLocked(main, lock, async () => ({ value: await change() }));
  if (!done) throw new ScratchFenced("a scratch node's step or another scratch command is running");
  return done.value;
}
