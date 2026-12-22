// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The welcome tour's sealing example (views/tour.ts), loaded by theme.js as the tour opens: it plays once its step shows. */
import { scrambleSample } from "../lib/site/sealing-sample.ts";

const sample = document.querySelector<HTMLElement>("#tour .sealing-sample");
const step = sample?.closest("section");
if (sample && step)
  void scrambleSample(
    sample,
    () =>
      new Promise<void>((shown) => {
        // theme.js shows a step by taking away its inert.
        const watch = new MutationObserver(check);
        function check() {
          if (step!.inert) return;
          watch.disconnect();
          shown();
        }
        watch.observe(step, { attributeFilter: ["inert"] });
        check();
      }),
  );
