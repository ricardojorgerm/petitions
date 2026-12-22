// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Two identical publication requests at once, the first taking the day's last place: the second is the first's
 * retry and answers as it did, since the daily cap and the guest switch are decided under the lock, after the
 * retry check.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { publishPetition } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { preparePublish, registerMember, type Member, openLog } from "@petitions/test-helpers/integration/actors";

let harness: TestHarness;
let author: Member;
beforeAll(async () => {
  harness = await createHarness();
  author = await registerMember(harness);
  await registerMember(harness);
  await registerMember(harness);
  await openLog(harness);
});
afterAll(() => harness.close());

it("answers an exact retry that raced its twin to the day's last place as published", async () => {
  const { storage } = harness.context;
  const { request } = await preparePublish(harness, author, { slug: "a-ultima-vaga" });
  const limits = await storage.getSiteLimits();
  const day = new Date(harness.clock.now()).toISOString().slice(0, 10);
  await storage.setSiteLimits({
    values: { ...limits.values, publicationsPerDay: (await storage.countPublicationsOn(day as never)) + 1 },
    revision: limits.revision + 1,
  });
  // The twin commits after this request's first retry check, before its checks of the limits.
  const keyring = vi.spyOn(storage, "getKeyring").mockImplementationOnce(async (accountId) => {
    expect(await publishPetition(harness.context, request)).toMatchObject({ ok: true });
    return storage.getKeyring(accountId);
  });
  try {
    expect(await publishPetition(harness.context, request)).toMatchObject({ ok: true });
  } finally {
    keyring.mockRestore();
  }
});
