// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Scratch at start-up and shutdown: open this node's journal and its link to the other nodes, attach the split publication, and let the node leave. */
import { setTimeout as sleep } from "node:timers/promises";
import {
  connect,
  REQUEST_BOUNDS,
  createSplitPublication,
  type ScratchNode,
  type Sql,
} from "@petitions/adapter-postgres";
import { attachSplitPublication, type ServerDependencies } from "../dependencies.ts";
import { errorName } from "../error-text.ts";
import { linkOverHttp, serveLink } from "./link.ts";
import { shardHealthLog } from "./maintenance.ts";
import type { ServerSettings } from "../server-settings.ts";

export interface ScratchRuntime {
  publicSql: Sql;
  /** This process as a scratch node: its reconcile step, and how it leaves. */
  node: ScratchNode;
  /** Stops answering the other nodes, then closes the journal. */
  close(): Promise<void>;
  /** Logs the node's health; only when the operator asked for it. */
  logShardHealth: (() => Promise<void>) | undefined;
}

/** Starts the scratch node on the journal `journal`. New pools are added to `pools`, which the server closes on shutdown. */
export async function startScratch(
  settings: ServerSettings,
  journal: string,
  { sql, pools, dependencies }: { sql: Sql; pools: Sql[]; dependencies: ServerDependencies },
): Promise<ScratchRuntime> {
  // Public pages only read: every session of their pool is read-only from the start, whichever database it is.
  const publicSql = connect(settings.publicDatabaseUrl ?? settings.databaseUrl, {
    max: settings.pools.public,
    settings: { ...REQUEST_BOUNDS, default_transaction_read_only: "on" },
  });
  pools.push(publicSql);
  const box = dependencies.context.secretBox;
  const address = settings.scratchNodeAddress;
  const split = await createSplitPublication({
    main: sql,
    journal,
    context: dependencies.context,
    ...(address ? { address: address.host, transport: linkOverHttp(box) } : {}),
    publicRead: publicSql,
    copies: settings.scratchCopies ?? 1,
    alert: dependencies.alert,
  });
  attachSplitPublication(dependencies, split);
  const link = address && serveLink({ hostname: settings.host, port: address.port, box, answer: split.node.answer });
  return {
    publicSql,
    node: split.node,
    async close() {
      link?.close();
      link?.closeAllConnections();
      await split.node.close();
    },
    logShardHealth: settings.scratchLogShardHealth ? shardHealthLog(split) : undefined,
  };
}

/** What the shipped stop timeouts (90 s) leave for leaving, before `SHUTDOWN_GRACE_SECONDS` and the preStop pause. */
const LEAVE_MS = 60_000;

/**
 * The node leaves before its server stops, for at most `LEAVE_MS`: an attempt that fails is said and made again. A
 * node still waiting then stops with what it holds, which its journal brings back.
 */
export async function leaveScratch(node: ScratchNode): Promise<void> {
  const until = AbortSignal.timeout(LEAVE_MS);
  const said = {
    left: "scratch node left: its shards are with the other nodes",
    kept: "scratch node keeps its shards: no other node is present",
    waiting: "scratch node stops with what too few other nodes hold: keep its volume and start it again",
  };
  while (!until.aborted) {
    try {
      console.log(said[await node.leave(until)]);
      return;
    } catch (error) {
      console.warn(`scratch node cannot leave yet (${errorName(error)})`);
      await sleep(1_000);
    }
  }
  console.warn(said.waiting);
}
