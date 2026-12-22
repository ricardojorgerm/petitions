// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Split intake through the scratch nodes and atomic public publication into main, which retains replica-capable WAL. */
import { type Sql } from "./connection.ts";
import { ScratchBusy } from "./scratch/layout.ts";
import type { LinkTransport } from "./scratch/link.ts";
import { createScratchNode, type ScratchNode, type ScratchNodeOptions } from "./scratch/placement/reconcile.ts";
import { routeScratchIntake, type ScratchIntake } from "./scratch/placement/placement.ts";
import type { CoreContext } from "@petitions/core";
import { createPublicProjection, type PublicationSink, type PublicProjection } from "./public-projection.ts";
import { createPublisher, type PublicationTiming } from "./publication-import.ts";

export type { ScratchIntake };

/** The node options a split publication defaults for a node that is alone. */
type DefaultedNodeOptions = "address" | "transport" | "copies" | "alert";

/** What a split publication runs on: the scratch node's options, and where public reads go (main, or its replica). */
export type SplitPublicationStores = Omit<ScratchNodeOptions, DefaultedNodeOptions> &
  Partial<Pick<ScratchNodeOptions, DefaultedNodeOptions>> & { publicRead?: Sql };

/**
 * A split publication: intake through durable scratch, publication into main, and public reads of what main
 * has committed (`PublicProjection`). The node is for the server's link, maintenance and shutdown; the routes use
 * intake, publication and the public reads.
 */
export interface SplitPublication extends Omit<PublicProjection, keyof PublicationSink> {
  /** Sends each operation to its shard's owner, as main names it when the operation arrives. */
  intake: ScratchIntake;
  /** Imports the closed slots' sealed batches into main and advances the public cutoff. */
  publish(context: CoreContext): Promise<{ roots: number; transitions: number }>;
  lastPublicationTiming(): PublicationTiming | undefined;
  /** This process as a node: what it answers the others, its reconcile step, and how it leaves. */
  node: ScratchNode;
}

const noLink: LinkTransport = () => () => Promise.reject(new ScratchBusy("this scratch node has no link to others"));

export async function createSplitPublication({
  main,
  publicRead = main,
  address = "",
  transport = noLink,
  copies = 1,
  alert = console.warn,
  ...options
}: SplitPublicationStores): Promise<SplitPublication> {
  const [mainMode] = await main`select current_setting('wal_level') as level`;
  if (mainMode?.level === "minimal") throw new Error("main PostgreSQL must retain replica-capable WAL");

  const node = await createScratchNode({ main, address, transport, copies, alert, ...options });

  const intake = routeScratchIntake(main, node.reach);
  const projection = await createPublicProjection(main, publicRead);
  const { publish, lastPublicationTiming } = createPublisher({ main, intake, projection });
  return {
    intake,
    publicStorage: projection.publicStorage,
    publicClock: projection.publicClock,
    publicSlotMinutes: projection.publicSlotMinutes,
    publicAnonymityFloor: projection.publicAnonymityFloor,
    readSnapshot: projection.readSnapshot,
    lastPublicationTiming,
    provisionalCounts: projection.provisionalCounts,
    completeThrough: projection.completeThrough,
    publish,
    node,
  };
}
