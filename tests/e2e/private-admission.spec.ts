// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect } from "@playwright/test";
import {
  test,
  addAuthenticator,
  publishSimplePetition,
  hook,
  OTHER_CC,
  receivedCount,
  type SentEmail,
  confirmLinkFrom,
  expectSigningDone,
} from "./support.ts";

test("split storage: the email click submits before the public clock advances", async ({ browser }) => {
  const author = await browser.newContext();
  const authorPage = await author.newPage();
  await addAuthenticator(author, authorPage);
  const slug = "private-before-public";
  await publishSimplePetition(authorPage, slug, "Assinatura sem espera pelo relógio público");
  await hook(authorPage, "batch");
  await author.close();
  const context = await browser.newContext();
  const page = await context.newPage();
  await addAuthenticator(context, page);
  await page.goto(`/${slug}/assinar`);
  await page.fill("#f-fullName", "Pessoa Fictícia");
  await page.fill("#f-identityDocument", OTHER_CC);
  await page.check("#consent");
  await page.click("#continue");
  await page.click("#create-account");
  await page.fill("#email", "private-before-clock@example.test");
  await page.click("#submit");
  await expect(page.locator("#waiting")).toBeVisible();
  await hook(page, "advance?minutes=255");
  await hook(page, "tick");
  const messages = (await hook(page, "emails", "GET")) as SentEmail[];
  const link = confirmLinkFrom(messages, "private-before-clock@example.test");
  const before = await (await page.request.get("/api/clock")).json();
  await page.goto(link);
  await expectSigningDone(page);
  expect(await (await page.request.get("/api/clock")).json()).toEqual(before);
  await page.goto(`/${slug}`);
  await expect.poll(() => receivedCount(page)).toBe(1);
  await hook(page, "batch");
  await page.reload();
  await expect.poll(() => receivedCount(page)).toBe(2);
  await context.close();
});
