// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A shard's holders as its owner reaches them: every listed holder holds a write durably before it is acknowledged. */
import type { IntakeOperation } from "@petitions/core";
import { ScratchCopyDisagrees, ScratchFenced } from "../layout.ts";
import type { NodeCalls } from "../link.ts";
import type { ShardCopy, ShardVersion } from "../shards.ts";
import { dropHolder, type ShardOwnership } from "../placement/registry.ts";
import type { SqlQueries } from "../../connection.ts";

export interface ShardHolders {
  /** The holders listed now. One dropped for silence leaves at once. */
  listed(): readonly string[];
  /**
   * Resolves once every listed holder holds `target` durably: by the step of `added`, the operations since the
   * version before, or else by the whole copy `copy` gives. A holder silent at the deadline is first taken off main's
   * list, so the write goes on with the copies that exist. Throws `ScratchFenced` when a holder answers that this
   * owner is deposed, or main no longer names this owner, however silent the others are; and `ScratchCopyDisagrees`.
   */
  confirm(target: ShardVersion, added: readonly IntakeOperation[], copy: () => ShardCopy): Promise<void>;
  /** The version of each listed holder that answers and holds the shard at this owner's epoch. */
  versions(): Promise<ShardVersion[]>;
}

/** The holders of one owner and epoch, each a node that `reach` finds; the link gives up on a silent one. */
export function holdersOverLink(
  main: SqlQueries,
  ownership: ShardOwnership,
  holders: readonly string[],
  reach: (holder: string) => NodeCalls,
  alert: (line: string) => void,
): ShardHolders {
  let listed = [...holders];
  const { shard } = ownership;

  /** Why `holder` does not hold `target`, or nothing when it does. */
  async function failureToHold(
    holder: string,
    target: ShardVersion,
    added: readonly IntakeOperation[],
    copy: () => ShardCopy,
  ): Promise<unknown> {
    try {
      const node = reach(holder);
      if (!(await node.takeEntries(shard, target, added))) await node.takeCopy(shard, copy());
      return undefined;
    } catch (error) {
      return error;
    }
  }

  return {
    listed: () => listed,
    async confirm(target, added, copy) {
      const asked = listed;
      const failures = await Promise.all(asked.map((holder) => failureToHold(holder, target, added, copy)));
      // A fence is not a reason to try again: publication defers a busy seal and advances, never past a fence.
      const disagreement = failures.find((failure) => failure instanceof ScratchCopyDisagrees);
      if (disagreement) alert(disagreement.message);
      const refusal = failures.find((failure) => failure instanceof ScratchFenced) ?? disagreement;
      if (refusal) throw refusal;
      for (const [index, holder] of asked.entries()) {
        if (failures[index] === undefined) continue;
        if (!(await dropHolder(main, ownership, holder)))
          throw new ScratchFenced("main no longer names this owner for the scratch shard");
        listed = listed.filter((kept) => kept !== holder);
      }
    },
    async versions() {
      const answers = await Promise.allSettled(
        listed.map(async (holder) => (await reach(holder).headers()).get(shard)),
      );
      return answers.flatMap((answer) =>
        answer.status === "fulfilled" && answer.value?.epoch === BigInt(ownership.epoch) ? [answer.value] : [],
      );
    },
  };
}
