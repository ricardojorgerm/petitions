// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What a node sees of the others in one reconcile step: which answer, what they hold, and which are away. */
import type { NodeCalls } from "../link.ts";
import type { ShardVersion } from "../shards.ts";
import type { Reach } from "./own-shards.ts";
import type { RegisteredNode, ScratchShard } from "./registry.ts";

/** How long a node must have been unreachable before it counts as away: its shards are taken over and placed elsewhere. */
const AWAY_AFTER_MS = 30_000;

export interface Peers {
  reach(node: string): NodeCalls;
  /** What each other node holds, for those that answered. */
  copies: ReadonlyMap<string, ReadonlyMap<number, ShardVersion>>;
  away(node: string): boolean;
  /** The nodes that shards may be placed on, this one included: listed, not leaving and not away. */
  present: string[];
}

/** Looks at the other nodes on behalf of the node `id`, and remembers between looks since when each is silent. */
export function watchPeers(id: string, reach: Reach) {
  /** When each node that does not answer was first seen not to. */
  const silentSince = new Map<string, number>();

  return async (nodes: readonly RegisteredNode[], rows: readonly ScratchShard[], now: number): Promise<Peers> => {
    const known = new Set([...nodes.map((node) => node.id), ...rows.map((row) => row.owner)]);
    const reachPeer = (node: string) => reach(node, nodes.find((listed) => listed.id === node)?.host);
    const copies = new Map<string, ReadonlyMap<number, ShardVersion>>();
    await Promise.allSettled(
      [...known].filter((node) => node !== id).map(async (node) => copies.set(node, await reachPeer(node).headers())),
    );

    for (const node of silentSince.keys()) if (!known.has(node)) silentSince.delete(node);
    for (const node of known) {
      if (node === id || copies.has(node)) silentSince.delete(node);
      else if (!silentSince.has(node)) silentSince.set(node, now);
    }
    const away = (node: string) => now - (silentSince.get(node) ?? now) >= AWAY_AFTER_MS;
    const present = nodes.filter((node) => !node.draining && !away(node.id)).map((node) => node.id);
    return { reach: reachPeer, copies, away, present };
  };
}
