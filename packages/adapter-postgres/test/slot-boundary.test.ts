// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * On a single database, closing a slot's logs and applying group changes wait for what is still being
 * accepted (which holds the shared intake lock), as publication does in split mode: nothing accepted lands in a
 * slot or a batch they have already moved past.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { applyGroupChanges, flushLogs } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { waitForLockWaiter } from "@petitions/test-helpers/integration/actors";

let h: TestHarness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());

for (const [name, job] of [
  ["closing a slot's logs", () => flushLogs(h.context, [])],
  ["applying group changes", () => applyGroupChanges(h.context)],
] as const)
  it(`${name} waits for an acceptance still in flight`, async () => {
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const accepting = h.context.storage.transaction(async (transaction) => {
      await transaction.lockAnonymousIntakeShared();
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    let finished = false;
    const running = Promise.resolve(job()).then(() => void (finished = true));
    await waitForLockWaiter(h, "anonymous-intake");
    expect(finished).toBe(false);
    release();
    await accepting;
    await running;
    expect(finished).toBe(true);
  });
