// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `pnpm scratch:discard --lose-unpublished` gives up what the scratch nodes hold and resumes from main's checkpoint:
 * every signature, admission and withdrawal acknowledged and not yet published is lost. For a restored main the nodes
 * do not fit, or a node gone for good (`--without <node id>`: not called, and taken off main's list). The other nodes
 * must answer at their `SCRATCH_NODE_ADDRESS`; `SERVER_SECRET` signs the calls. The server never does this by itself.
 */
import { discardScratchNodes, migrate } from "@petitions/adapter-postgres";
import { linkSettings, reportGone, runCommand, withoutOption } from "./run.ts";
import { errorDetails } from "../error-text.ts";

await runCommand({
  options: { "lose-unpublished": { type: "boolean", default: false }, ...withoutOption },
  positionals: 0,
  async settings({ values, environment }) {
    if (!values["lose-unpublished"])
      throw new Error("This loses everything acknowledged and not yet published. Pass --lose-unpublished to go on.");
    return { ...(await linkSettings(environment)), gone: values.without };
  },
  async run({ mainUrl, transport, gone }, open) {
    const main = open(mainUrl, { max: 2 });
    await migrate(main);
    for (const { node, operations } of await discardScratchNodes(main, transport, gone))
      process.stdout.write(`Node ${node}: emptied; it held ${operations} operations.\n`);
    reportGone(gone);
    process.stdout.write("Every shard starts empty at a new epoch. The public record is as main had it.\n");
  },
  failure: (error) =>
    `Scratch discard failed (${errorDetails(error)}). Nothing is half-done that running it again does not finish.`,
});
