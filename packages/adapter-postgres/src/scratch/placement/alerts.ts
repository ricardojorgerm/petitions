// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What a node tells its operator: shard numbers, counts and states, never content. */
import type { RegisteredNode, ScratchShard } from "./registry.ts";

/** Tells the operator of a named state once for each change of it: when it begins, when it differs, when it is over. */
export function standingAlerts(alert: (line: string) => void) {
  const told = new Map<string, string>();
  return (state: string, detail: string | undefined) => {
    if (told.get(state) === detail) return;
    if (detail === undefined) told.delete(state);
    else told.set(state, detail);
    alert(detail === undefined ? `${state}-cleared` : `${state} ${detail}`);
  };
}

/** A stopped journal wraps the first failure. Never print the command, its arguments or URL credentials. */
function cleanupError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const message = error.message
    .replace(/\/\/[^/\s@]*@/g, "//***@")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 300);
  return `${error.constructor.name}: ${message}`;
}

/** Why the journal's cleanup failed: `stopped` is the journal's own failure, when it has one. */
export const cleanupDelayed = (error: unknown, stopped: Error | undefined) =>
  stopped
    ? `${stopped.message}, restart required (${cleanupError(stopped.cause)})`
    : `journal cleanup will be retried (${cleanupError(error)})`;

/** The shards that have fewer copies than `copies`, or nothing when every shard has them. */
function missingCopies(shards: readonly ScratchShard[], copies: number) {
  const short = shards.filter((row) => 1 + row.holders.length < copies);
  if (!short.length) return undefined;
  const present = (count: number) => short.filter((row) => 1 + row.holders.length === count).map((row) => row.shard);
  const groups = [...new Set(short.map((row) => 1 + row.holders.length))].sort();
  return groups.map((count) => `shards ${present(count).join(",")} have ${count} of ${copies} copies`).join("; ");
}

/** Each state a finished step reports on, with its detail while it lasts. */
export function stepStates(found: {
  nodes: readonly RegisteredNode[];
  rows: readonly ScratchShard[];
  /** The shards this node served and did not hand over, as it left them. */
  kept: readonly ScratchShard[];
  /** The shards this node holds at a later epoch than main names. */
  behind: readonly number[];
  away: (node: string) => boolean;
  peersPresent: number;
  leaving: boolean;
  copies: number;
  address: string;
}): [state: string, detail: string | undefined][] {
  const { nodes, rows, kept, behind, away, peersPresent, leaving, copies, address } = found;
  const short = leaving ? undefined : missingCopies(kept, copies);
  const lost = rows.filter((row) => away(row.owner) && !row.holders.length).map((row) => row.shard);
  const unreachable = !address && peersPresent > 0;
  return [
    ["scratch-registry-behind", behind.length ? `shards ${behind.join(",")}; see scratch:reconcile` : undefined],
    ["scratch-copies-missing", short && `${short}; ${peersPresent + 1} nodes are present`],
    [
      "scratch-owner-away",
      lost.length ? `shards ${lost.join(",")} have no reachable copy; publication is held` : undefined,
    ],
    [
      "scratch-copies-setting-differs",
      nodes.some((node) => node.copies !== copies) ? "nodes were started with different SCRATCH_COPIES" : undefined,
    ],
    ["scratch-node-unreachable", unreachable ? "set SCRATCH_NODE_ADDRESS: other nodes are present" : undefined],
  ];
}
