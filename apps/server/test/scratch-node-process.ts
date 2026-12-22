// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * One scratch node in a process of its own, for a test that kills it: it answers on the link at `NODE_PORT`, takes
 * every shard from the node `PARENT`, and reconciles every half second. It prints "ready <id>" once it serves.
 */
import { once } from "node:events";
import { connect, createScratchNode } from "@petitions/adapter-postgres";
import { hmacSha256 } from "@petitions/crypto/primitives";
import { linkOverHttp, serveLink } from "../src/scratch/link.ts";

const env = (name: string) => process.env[name] ?? "";
const key = Buffer.from(env("LINK_KEY"), "hex");
const box = { mac: (_context: string, body: Uint8Array) => hmacSha256(key, body) };
const parent = env("PARENT");
const now = new Date(env("NOW"));
const context = { clock: { now: () => now }, settings: () => ({ slotMinutes: Number(env("SLOT_MINUTES")) }) };

const node = await createScratchNode({
  main: connect(env("MAIN_URL"), { schema: env("MAIN_SCHEMA"), max: 4 }),
  journal: env("JOURNAL"),
  context: context as Parameters<typeof createScratchNode>[0]["context"],
  address: `127.0.0.1:${env("NODE_PORT")}`,
  transport: linkOverHttp(box),
  copies: 1,
  alert: (line) => console.error(line),
  place: (nodes) => new Map(Array.from({ length: 18 }, (_, shard) => [shard, [nodes.find((id) => id !== parent)!]])),
});
await once(serveLink({ hostname: "127.0.0.1", port: Number(env("NODE_PORT")), box, answer: node.answer }), "listening");
setInterval(() => void node.reconcile().catch(() => undefined), 500);
console.log(`ready ${node.id}`);
