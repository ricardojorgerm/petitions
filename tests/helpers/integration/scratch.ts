// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Scratch nodes in a test: each node's journal in a Valkey database of the test's own, on the one test Valkey
 * (`SCRATCH_VALKEY_TEST_URL`), and the link between the nodes inside the test's process.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { onTestFinished } from "vitest";
import { leaseScratchJournal } from "./scratch-journals.ts";
import { openRelay, type Relay } from "./scratch-relay.ts";
import {
  createScratchNode,
  createSplitPublication,
  type LinkTransport,
  type ScratchNode,
  type SplitPublication,
  type SplitPublicationStores,
  unanswered,
} from "@petitions/adapter-postgres";

export { hasScratchJournals, leaseScratchJournal } from "./scratch-journals.ts";

/** `leaseScratchJournal` for the running test, given back when it ends. */
export async function scratchJournal(): Promise<string> {
  const { url, release } = await leaseScratchJournal();
  onTestFinished(release);
  return url;
}

/** The journal behind `relay` answers nothing from now on, and its next tick hangs: what is then made durable waits. */
export async function hangJournal(relay: Relay): Promise<void> {
  relay.silence();
  await sleep(1_200);
}

/** `scratchJournal` reached through a relay, which the test can break (`hangJournal`). */
export async function relayedJournal(): Promise<Relay> {
  const relay = await openRelay(await scratchJournal());
  onTestFinished(() => relay.close());
  return relay;
}

/**
 * `createSplitPublication` on a journal of the running test's own, unless one is given; its node stops when the test
 * ends. A test that closed main first leaves the node's lease to lapse.
 */
export async function splitPublication(
  options: Omit<SplitPublicationStores, "journal"> & { journal?: string },
): Promise<SplitPublication> {
  const split = await createSplitPublication({ ...options, journal: options.journal ?? (await scratchJournal()) });
  onTestFinished(() => split.node.close().catch(() => undefined));
  return split;
}

/**
 * The link between the nodes of one test, inside its process: a call goes to the node listening at the address,
 * written and read as on the wire. An address nobody listens at refuses the connection; a silenced one answers
 * nothing until it is healed or the caller gives up.
 */
export function linkInProcess() {
  const listening = new Map<string, ScratchNode["answer"]>();
  /** For each silenced address, what ends its silence. */
  const silenced = new Map<string, { healed: Promise<void>; heal(): void }>();
  const transport: LinkTransport = (address) => async (call, signal) => {
    const silence = silenced.get(address);
    if (silence) {
      const gaveUp = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(unanswered("the scratch node did not answer")), { once: true }),
      );
      await Promise.race([silence.healed, gaveUp]);
    }
    const answer = listening.get(address);
    if (!answer) throw unanswered("no scratch node listens at this address");
    return answer(call);
  };
  return {
    transport,
    listen: (address: string, node: ScratchNode) => void listening.set(address, node.answer),
    close: (address: string) => void listening.delete(address),
    silence(address: string) {
      if (silenced.has(address)) return;
      let heal!: () => void;
      const healed = new Promise<void>((resolve) => (heal = resolve));
      silenced.set(address, { healed, heal });
    },
    heal(address: string) {
      silenced.get(address)?.heal();
      silenced.delete(address);
    },
  };
}

/** A node joins on each of `journals`, reaching the others over `link`; `addressOf` names where each answers. */
export async function joinScratchNodes(
  options: Pick<SplitPublicationStores, "main" | "context" | "copies">,
  journals: readonly string[],
  link: ReturnType<typeof linkInProcess>,
  addressOf: (index: number) => string,
): Promise<ScratchNode[]> {
  const nodes: ScratchNode[] = [];
  for (const [index, journal] of journals.entries()) {
    const address = addressOf(index);
    const node = await createScratchNode({
      ...options,
      copies: options.copies ?? 1,
      journal,
      address,
      transport: link.transport,
      alert: () => undefined,
    });
    onTestFinished(() => node.close().catch(() => undefined));
    link.listen(address, node);
    nodes.push(node);
  }
  return nodes;
}

/** The nodes reconcile in turn until a turn in which none finds anything to do: every shard is where it should be. */
export async function settleScratchNodes(nodes: readonly ScratchNode[]): Promise<void> {
  for (let turn = 0; turn < 12; turn++) {
    let progressed = false;
    for (const node of nodes) progressed = (await node.reconcile()).progressed || progressed;
    if (!progressed) return;
  }
}
