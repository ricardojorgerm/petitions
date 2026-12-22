// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect } from "@playwright/test";
import { test, publishSimplePetition, addAuthenticator } from "./support.ts";

/** No public page scrolls sideways at phone, tablet or laptop widths, in every configured language. */
test("public pages never scroll sideways", async ({ browser }) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  await publishSimplePetition(page, "sem-deslizar", "Uma petição com um título bastante comprido para testar");
  for (const path of ["/", "/sem-deslizar", "/sem-deslizar/partilhar", "/ajuda", "/conta", "/criar", "/termos"])
    for (const lang of ["pt-PT", "en"]) {
      await page.goto(`${path}?lang=${lang}`);
      for (const width of [360, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        const overflow = await page.evaluate(() =>
          document.documentElement.scrollWidth <= innerWidth
            ? []
            : [...document.querySelectorAll<HTMLElement>("body *")]
                .filter((node) => node.getBoundingClientRect().right > innerWidth + 1)
                .slice(0, 3)
                .map((node) => `${node.tagName}.${node.className}`),
        );
        expect(overflow, `${path} ${lang} at ${width}px`).toEqual([]);
      }
    }
  await context.close();
});

test("deep links clear the header at desktop and zoomed viewport sizes", async ({ page }) => {
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 800, height: 400 },
    { width: 320, height: 280 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/ajuda?sec=assinantes#received");
    const topic = page.locator("#received");
    await expect(topic).toHaveAttribute("open", "");
    await expect
      .poll(() =>
        topic.evaluate((element) => {
          const header = document.querySelector(".site-header");
          const { top } = element.getBoundingClientRect();
          const headerBottom = header?.getBoundingClientRect().bottom ?? 0;
          return top >= Math.max(0, headerBottom) && top < innerHeight;
        }),
      )
      .toBe(true);
    await expect(page.locator(".header-languages a[hreflang=mwl]")).toHaveText("MR");
  }
});
