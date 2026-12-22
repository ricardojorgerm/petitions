// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import { test } from "./support.ts";
import { socialCardSvg, type CardShape, type SocialCardInput } from "../../packages/rendering/src/social-card.ts";

const faces = [
  ["Public Sans", 400, "PublicSans-Regular.ttf"],
  ["Public Sans", 700, "PublicSans-Bold.ttf"],
  ["Libre Caslon Text", 700, "LibreCaslonText-Bold.ttf"],
]
  .map(
    ([family, weight, file]) =>
      `@font-face { font-family: "${family}"; font-weight: ${weight}; src: url(data:font/ttf;base64,${readFileSync(new URL(`../../apps/server/static/fonts/${file}`, import.meta.url)).toString("base64")}) }`,
  )
  .join("\n");
const input: SocialCardInput = {
  title: "Pela Vida Independente das Pessoas com Deficiência",
  host: "localhost:3000",
  siteName: "Petições",
  path: "/pela-vida-independente-das-pessoas-com-deficiencia",
  received: 1,
  goal: 50,
  author: { name: "Centro de Vida Independente", verified: true },
  font: "Public Sans",
  text: {
    hero: "1 / 50",
    heroLabel: "assinaturas · faltam 49",
    by: "Por",
    cta: "Assine agora",
    urgency: "",
    tag: "Até 3 jan 2027",
  },
};

for (const shape of ["wide", "square"] as CardShape[]) {
  test(`${shape} card keeps full URLs inside the footer and clear of the action`, async ({ page }) => {
    for (const path of ["/curta", input.path!, `/${"w".repeat(80)}`, `/${"i".repeat(80)}`]) {
      const card = socialCardSvg({ ...input, path }, shape);
      await page.setContent(`<style>${faces}</style>${card}`);
      await page.evaluate(() => document.fonts.ready);
      const boxes = await page.evaluate(() => {
        const bounds = (selector: string) => {
          const box = document.querySelector<SVGGraphicsElement>(selector)!.getBBox();
          return { x: box.x, y: box.y, right: box.x + box.width, bottom: box.y + box.height };
        };
        return { address: bounds("[data-card-address]"), action: bounds("[data-card-cta]") };
      });
      const left = shape === "wide" ? 64 : 88;
      const right = 1200 - left;
      expect(boxes.address.x).toBeGreaterThanOrEqual(left - 1);
      expect(boxes.address.right).toBeLessThanOrEqual(right + 1);
      expect(boxes.address.bottom).toBeLessThan(shape === "wide" ? 630 : 1200);
      expect(boxes.address.y > boxes.action.bottom || boxes.address.x > boxes.action.right + 20).toBe(true);
      await expect(page.locator("[data-card-address]")).toHaveText(`${input.host}${path}`);
    }
  });
}
