// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { scrambleSample } from "../../lib/site/sealing-sample.ts";

/** Plays the sealing example's sample once its box has faded in. */
export function scrambleSealingExample(): void {
  const sample = document.querySelector<HTMLElement>(".sealing-sample");
  if (sample)
    void scrambleSample(sample, async () => {
      // Safari can run this before the stylesheet applies, so the box's fade is only certain to exist after load.
      if (document.readyState !== "complete")
        await new Promise((done) => addEventListener("load", done, { once: true }));
      await sample.parentElement?.getAnimations()[0]?.finished;
    });
}
