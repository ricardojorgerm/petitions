// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it } from "vitest";
import { readScratchStatus } from "../src/scratch/placement/status.ts";
import { createTestDatabase } from "../src/testing.ts";

it("reports the nodes, and each shard's owner, holders and copies present and wanted, from main alone", async () => {
  const database = await createTestDatabase();
  const sql = database.sql;
  try {
    expect((await readScratchStatus(sql)).nodes).toEqual([]);
    await sql`insert into scratch_shards (shard, owner, epoch)
      select shard, 'node-a', 0 from generate_series(0, 17) as shard`;
    await sql`update scratch_shards set owner = 'node-b', epoch = 2, holders = '{"node-a","gone"}' where shard = 7`;
    await sql`insert into scratch_nodes (id, host, copies, draining) values
      ('node-a', 'a.internal:5432', 2, false), ('node-b', 'b.internal:5432', 3, true)`;

    const status = await readScratchStatus(sql);

    expect(status.publication?.secondsBehind).toBeGreaterThanOrEqual(0);
    expect(status.nodes).toEqual([
      { id: "node-a", host: "a.internal:5432", copies: 2, draining: false, owns: 17, holds: 1 },
      { id: "node-b", host: "b.internal:5432", copies: 3, draining: true, owns: 1, holds: 0 },
    ]);
    expect(status.shards[0]).toEqual({
      shard: 0,
      owner: "node-a",
      epoch: "0",
      holders: [],
      copies: 1,
      copiesWanted: 2,
    });
    expect(status.shards[7]).toEqual({
      shard: 7,
      owner: "node-b",
      epoch: "2",
      holders: ["node-a", "gone"],
      copies: 3,
      copiesWanted: 3,
    });
  } finally {
    await database.drop();
  }
});
