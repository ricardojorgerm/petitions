// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { floorToSlot } from "@petitions/core";
import { randomBytes } from "@petitions/crypto";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { attachSplitPublication, buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";

/** Public reads see a publication's clock, which stands still between slot cutoffs; time still passes. */
describe("public reads between two publications", () => {
  let h: TestHarness;
  let app: ReturnType<typeof createApp>;
  let cutoff: Date;
  let petitionId: string;
  beforeAll(async () => {
    h = await createHarness();
    const author = await registerMember(h);
    ({ petitionId } = await publish(h, author, { slug: "entre-cortes" }));
    const dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: { send: async () => {} },
      clock: h.clock,
    });
    dependencies.actualClock = dependencies.context.clock; // as the server does (start.ts)
    cutoff = floorToSlot(h.clock.now(), 15);
    attachSplitPublication(dependencies, {
      publicStorage: h.context.storage,
      publicClock: { now: () => cutoff },
      publicSlotMinutes: () => 15,
      publicAnonymityFloor: () => undefined,
    } as never);
    app = createApp(dependencies);
  });
  afterAll(() => h?.close());

  it("keeps a page that changes at the next cutoff only until then", async () => {
    h.clock.current = new Date(cutoff.getTime() + 10 * 60_000);
    const response = await app.request(`/api/petitions/${petitionId}/submissions-log?page=0`);
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
  });

  it("reads the site's figures again after half a minute, though no publication came", async () => {
    const figures = async () => (await (await app.request("/")).text()).match(/class="stat-line">([^<]*)</)?.[1];
    const before = await figures();
    await publish(h, await registerMember(h), { slug: "mais-uma" });
    h.clock.current = new Date(h.clock.now().getTime() + 10_000);
    expect(await figures()).toBe(before);
    expect((await (await app.request("/?q=mais-uma")).text()).match(/class="stat-line">([^<]*)</)?.[1]).toBe(before);
    h.clock.current = new Date(h.clock.now().getTime() + 30_000);
    expect(await figures()).not.toBe(before);
  });
});
