// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it } from "vitest";
import { markdown } from "../src/markdown.ts";

it("never puts markup inside a link's address: one that emphasis would reach into stays text", () => {
  expect(markdown("See [the plan](https://example.org/a*b*c), *this* and [that](https://example.org/x).")).toBe(
    '<p>See [the plan](https://example.org/a<em>b</em>c), <em>this</em> and <a href="https://example.org/x" rel="nofollow noopener noreferrer">that</a>.</p>',
  );
});
