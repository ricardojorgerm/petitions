// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The page helpers that hold a control busy while work runs, and that let only the newest answer draw. */
import { expect, it } from "vitest";
import { beginLatestRequest, petitionPath, withBusy } from "../src/lib/site/dom.ts";

/** A control as the helpers see it: its disabled state and its attributes. */
const control = () => {
  const attributes = new Map<string, string>();
  return {
    disabled: false,
    attributes,
    setAttribute: (name: string, value: string) => void attributes.set(name, value),
  } as unknown as HTMLButtonElement & { attributes: Map<string, string> };
};

it("holds every control busy while the work runs, and clears them when it fails", async () => {
  const button = control();
  const fieldset = control();
  let during: unknown[] = [];
  await expect(
    withBusy([button, fieldset], async () => {
      during = [button.disabled, button.attributes.get("aria-busy"), fieldset.disabled];
      throw new Error("refused");
    }),
  ).rejects.toThrow("refused");
  expect(during).toEqual([true, "true", true]);
  expect([button.disabled, button.attributes.get("aria-busy"), fieldset.disabled]).toEqual([false, "false", false]);
  expect(await withBusy(button, async () => "answer")).toBe("answer");
  expect(button.disabled).toBe(false);
});

it("runs no second work on a control still busy with the first", async () => {
  const button = control();
  let runs = 0;
  let finish!: () => void;
  const first = withBusy(button, () => {
    runs++;
    return new Promise<void>((resolve) => (finish = resolve));
  });
  expect(await withBusy(button, async () => void runs++)).toBeUndefined();
  finish();
  await first;
  expect(runs).toBe(1);
  await withBusy(button, async () => void runs++);
  expect(runs).toBe(2);
});

it("lets only the newest work started for a part count", () => {
  const part = {};
  const first = beginLatestRequest(part);
  expect(first()).toBe(true);
  const second = beginLatestRequest(part);
  expect([first(), second()]).toEqual([false, true]);
  // Another part keeps its own count.
  expect(beginLatestRequest({})()).toBe(true);
  expect(second()).toBe(true);
});

it("builds a petition's path with its slug as one segment, whatever it holds", () => {
  expect(petitionPath("arvores", "/assinar")).toBe("/arvores/assinar");
  expect(petitionPath("../api/x?y#z")).toBe("/..%2Fapi%2Fx%3Fy%23z");
});
