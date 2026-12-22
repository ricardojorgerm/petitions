// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The week's ticket key for a request, by this device's clock. Near the weekly changeover a clock a few minutes
 * off is in the other week than the site, which answers `epoch-changed`: that answer is the signal, and the
 * request goes once more with the key of the week on the nearer side (the one before when this device is early
 * in its week, the one after when it is late), which is in the public log too. The person is never asked to
 * start again for it: that would read the same clock.
 */
import { currentEpochKey, type EpochKey } from "./groups.ts";
import { retryOnCode } from "../site/api.ts";

export async function withWeekKey<T>(ask: (epoch?: EpochKey) => Promise<T>): Promise<T> {
  const epoch = await currentEpochKey();
  return retryOnCode(["epoch-changed"], 2, async (retry) => {
    if (!retry) return ask(epoch);
    const { issueFrom, issueUntil } = epoch!;
    return ask(
      await currentEpochKey(new Date(2 * Date.now() < +issueFrom + +issueUntil ? +issueFrom - 1 : issueUntil)),
    );
  });
}
