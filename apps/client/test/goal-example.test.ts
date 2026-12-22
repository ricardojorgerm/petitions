// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it } from "vitest";
import { goalExampleFrame } from "../src/lib/petitions/goal-example.ts";

it("advances monotonically across goals and finishes on the largest target", () => {
  const frames = [0, 1500, 3000, 4500, 9000].map((ms) => goalExampleFrame([10, 100], ms));
  for (let i = 1; i < frames.length; i++) expect(frames[i]!.count).toBeGreaterThanOrEqual(frames[i - 1]!.count);
  expect(frames[0]).toMatchObject({ count: 0, goal: 10, fill: 0 });
  expect(frames.at(-1)).toMatchObject({ count: 100, goal: 100, fill: 1, done: true });
  expect(goalExampleFrame([100], 9000)).toMatchObject({ count: 100, goal: 100, done: true });
});
