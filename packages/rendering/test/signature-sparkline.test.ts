// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTranslator } from "@petitions/core";
import { signatureSparkline } from "../src/signature-sparkline.ts";

const t = createTranslator(
  "en",
  JSON.parse(readFileSync(new URL("../../../locales/en.json", import.meta.url), "utf8")),
);
const base = { preview: false, currentDay: "2026-11-06", counts: { received: 19, downloads: 0 } };
const render = (activity: { day: string; count: number }[]) => signatureSparkline({ ...base, activity }, t);
const linePoints = (out: ReturnType<typeof render>) => {
  const value = typeof out === "string" ? out : out.value;
  const path = value.match(/class="sparkline-line" d="([^"]+)"/)![1]!;
  return [...path.matchAll(/[ML]([\d.]+) ([\d.]+)/g)].map((match) => [Number(match[1]), Number(match[2])]);
};

describe("signature growth sparkline", () => {
  it("gives a single active day a visible diagonal ramp and an arrow", () => {
    const out = render([{ day: base.currentDay, count: 19 }]);
    expect(typeof out).not.toBe("string");
    const points = linePoints(out);
    const end = points.at(-1)!;
    const previous = points.at(-2)!;
    expect(end[0]! - previous[0]!).toBeGreaterThan(100);
    expect(end[1]).toBeLessThan(previous[1]!);
    expect(out).toMatchObject({ value: expect.stringContaining('marker-end="url(#sparkline-arrow)"') });
    expect(out).toMatchObject({ value: expect.stringContaining("19 signatures in the last 30 days.") });
  });

  it("accumulates gains while leaving inactive days flat", () => {
    const points = linePoints(
      render([
        { day: "2026-11-04", count: 4 },
        { day: "2026-11-06", count: 15 },
      ]),
    );
    expect(points[2]![1]).toBe(points[3]![1]);
    for (let i = 1; i < points.length; i++) expect(points[i]![1]).toBeLessThanOrEqual(points[i - 1]![1]!);
  });

  it("ignores stale and future activity", () => {
    expect(
      render([
        { day: "2026-10-01", count: 4 },
        { day: "2026-11-07", count: 15 },
      ]),
    ).toBe("");
  });

  it("does not draw missing or delayed data, or a draft preview", () => {
    const model = { ...base, activity: [{ day: base.currentDay, count: 19 }] };
    expect(signatureSparkline({ ...model, preview: true }, t)).toBe("");
    expect(signatureSparkline({ ...model, counts: { ...base.counts, delayed: true } }, t)).toBe("");
    expect(render([])).toBe("");
  });
});
