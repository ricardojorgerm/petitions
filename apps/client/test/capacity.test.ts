// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capacityAlertLine, runGroupBatch } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { registerMember } from "@petitions/test-helpers/integration/actors";

describe("the daily capacity line", () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createHarness({ treeDepth: 16 });
  });
  afterAll(() => harness.close());

  it("gives yesterday's counts, the database size and the group fill, and nothing about anyone", async () => {
    for (let index = 0; index < 3; index++) await registerMember(harness);
    await runGroupBatch(harness.context);
    harness.clock.advanceDays(1);
    const line = await capacityAlertLine(harness.context);
    expect(line).toMatch(
      /^capacity accounts-yesterday=3 publications-yesterday=0 admissions-yesterday=0 top-domain-share=0% database-mb=\d+ group-fill=0\.0%$/,
    );
  });

  it("warns once the group is 80 % full", async () => {
    const { storage } = harness.context;
    const original = storage.countGroupLeaves;
    storage.countGroupLeaves = async () => Math.ceil(0.8 * 2 ** 16);
    try {
      expect(await capacityAlertLine(harness.context)).toMatch(/^capacity-warning .* group-fill=80\.0%$/);
    } finally {
      storage.countGroupLeaves = original;
    }
  });
});
