// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `pnpm scratch:reconcile` checks over the link that no node main lists holds a shard at a newer epoch than main's
 * registry, as after main was restored from an older backup; `--repair` then makes main follow the nodes, shard by
 * shard. `--without <node id>` names each node gone for good, which is not called; a repair takes it off main's list.
 * The other nodes must be running and reachable at their `SCRATCH_NODE_ADDRESS`; `SERVER_SECRET` signs the calls.
 */
import { checkScratchRegistry, migrate, repairScratchRegistry } from "@petitions/adapter-postgres";
import { linkSettings, reportGone, runCommand, withoutOption } from "./run.ts";
import { errorDetails } from "../error-text.ts";

await runCommand({
  options: { repair: { type: "boolean", default: false }, ...withoutOption },
  positionals: 0,
  async settings({ values, environment }) {
    return { ...(await linkSettings(environment)), repair: values.repair, gone: values.without };
  },
  async run({ mainUrl, transport, repair, gone }, open) {
    const main = open(mainUrl, { max: 2 });
    if (!repair) {
      await checkScratchRegistry(main, transport, gone);
      process.stdout.write("No newer shard epochs found on the scratch nodes.\n");
      return 0;
    }
    await migrate(main);
    const repairs = await repairScratchRegistry(main, transport, gone);
    for (const found of repairs)
      process.stdout.write(
        found.outcome === "repaired"
          ? `Shard ${found.shard}: main had epoch ${found.mainEpoch}; node ${found.owner} held ${found.count} operations and now owns it at epoch ${found.epoch}.\n`
          : `Shard ${found.shard}: NOT repaired. Nodes hold different operations at epoch ${found.epoch}, count ${found.count}.\n`,
      );
    reportGone(gone);
    const unrepaired = repairs.filter((found) => found.outcome !== "repaired").length;
    process.stdout.write(
      repairs.length
        ? `Main follows the nodes for ${repairs.length - unrepaired} shards; ${unrepaired} left. Holders are listed again by upkeep.\n`
        : "Main's registry is not behind any scratch node. Nothing was changed.\n",
    );
    return unrepaired ? 1 : 0;
  },
  failure: (error) => `Scratch reconcile failed (${errorDetails(error)})`,
});
