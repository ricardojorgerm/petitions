// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { sleep } from "./dom.ts";

const GLYPHS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghkmnpqrstvwxyz23456789#!=%&";
/** How long a position shows the typed character, then how many glyphs it runs through and how long each shows. */
const TYPED_MS = 60;
const TURNS = 3;
const TURN_MS = 30;

/**
 * Plays a sealed sample (views/sealed-sample.ts): it waits blank for `ready`, then each position shows the
 * typed character (its `data-typed`), runs through glyphs and settles on the sample's own text.
 */
export async function scrambleSample(sample: HTMLElement, ready: () => Promise<unknown>): Promise<void> {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const final = [...sample.textContent];
  const typed = [...(sample.dataset["typed"] ?? "")];
  // A space keeps the line its height while it waits.
  sample.textContent = "\u00a0";
  await ready();
  const show = async (settled: number, next: string, milliseconds: number) => {
    sample.textContent = final.slice(0, settled).join("") + next;
    await sleep(milliseconds);
  };
  for (let position = 0; position < final.length; position++) {
    // The sample is longer than what was typed: its last positions only scramble.
    const original = typed[position];
    if (original) await show(position, original, TYPED_MS);
    for (let turn = 0; turn < TURNS; turn++)
      await show(position, GLYPHS.charAt(Math.floor(Math.random() * GLYPHS.length)), TURN_MS);
  }
  sample.textContent = final.join("");
}
