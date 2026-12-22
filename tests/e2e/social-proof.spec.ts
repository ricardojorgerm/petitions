// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import { test, addAuthenticator, hook, publishSimplePetition } from "./support.ts";

test("share tools lazy-load on request and generate a local A5 flyer PDF with no petition-specific network leak", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await addAuthenticator(context, page);
  const slug = "social-proof-browser";
  await publishSimplePetition(page, slug, "Uma causa para partilhar");
  await hook(page, "batch");

  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto(`/${slug}?lang=en`);
  expect(requests.some((url) => /share-tools-/.test(url))).toBe(false);
  await page.click(".petition-share-row > summary");
  await page.click("#share-words > summary");
  await expect(page.locator("#share-message")).toHaveValue(new RegExp(`^Sign this petition: .*\\n.*${slug}\\n$`));
  await expect(page.locator("#share-supported")).toHaveCount(0);

  const loaded = requests.length;
  await page.click("#share-card");
  await expect(page.locator(".share-preview img")).toHaveAttribute("src", /^blob:/);
  await page.click("#share-print > summary");
  const download = page.waitForEvent("download");
  await page.click("#share-flyer");
  const flyer = await download;
  expect(flyer.suggestedFilename()).toBe(`${slug}-flyer-a5.pdf`);
  expect(
    readFileSync((await flyer.path())!)
      .subarray(0, 5)
      .toString(),
  ).toBe("%PDF-");
  expect(
    requests
      .slice(loaded)
      .filter(
        (url) =>
          /^https?:/.test(url) &&
          !/\/static\/build\/share-pdf-worker-[\w-]+\.js$/.test(url) &&
          !/\/static\/fonts\/[\w-]+\.ttf$/.test(url) &&
          !/\/partilhar\/preview\.png\?/.test(url),
      ),
  ).toEqual([]);
  expect(requests.every((url) => url.startsWith("http://localhost:") || url.startsWith("blob:"))).toBe(true);
  await context.close();
});
