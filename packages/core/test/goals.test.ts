// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { goals, parseGoals, validGoals } from "../src/goals.ts";
import { goalsSchema } from "../src/schemas.ts";

describe("goals beside the count", () => {
  it("sorts and de-duplicates without changing the stored goals", () => {
    const stored = [1000, 100, 1000, 500];
    expect(goals(stored, 427)).toEqual({ next: 500, previous: [100], upcoming: [1000] });
    expect(stored).toEqual([1000, 100, 1000, 500]);
  });

  it("counts a goal equal to the received count as met", () => {
    expect(goals([100, 500], 500)).toEqual({ next: undefined, previous: [100, 500], upcoming: [] });
    expect(goals([100, 500], 499)).toEqual({ next: 500, previous: [100], upcoming: [] });
  });

  it("has nothing to show without goals", () => {
    expect(goals([], 10)).toEqual({ next: undefined, previous: [], upcoming: [] });
  });

  it("handles very large numbers and ignores values that are not goals", () => {
    expect(goals([10_000_000, 0, -5, 2.5], 1)).toEqual({ next: 10_000_000, previous: [], upcoming: [] });
  });

  it("puts every goal ahead when nothing is received yet", () => {
    expect(goals([2500, 100], 0)).toEqual({ next: 100, previous: [], upcoming: [2500] });
  });
});

describe("goals as the author types them", () => {
  it("reads a comma-separated list, and nothing from a blank one", () => {
    expect(parseGoals(" 100, 500 ,1000")).toEqual([100, 500, 1000]);
    expect(parseGoals("  ")).toEqual([]);
  });

  it("accepts exactly what a published petition may carry", () => {
    const published = (goals: number[]) => goalsSchema.safeParse({ milestones: goals }).success;
    const tooMany = Array.from({ length: 11 }, (_, index) => index + 1);
    for (const goals of [[100, 10_000_000], [0], [1.5], [10_000_001], [5, 5], parseGoals("100, mil"), tooMany])
      expect(validGoals(goals)).toBe(published(goals) && new Set(goals).size === goals.length);
    expect(validGoals([100, 10_000_000])).toBe(true);
  });
});
