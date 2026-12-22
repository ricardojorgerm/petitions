// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, type Page } from "@playwright/test";
import {
  test,
  addAuthenticator,
  hook,
  OTHER_CC,
  publishSimplePetition,
  receivedCount,
  copy,
  type SentEmail,
  confirmLinkFrom,
  expectSigningDone,
} from "./support.ts";

async function signWithExistingAccount(page: Page, slug: string, email: string): Promise<void> {
  await page.goto(`/${slug}/assinar`);
  await page.fill("#f-fullName", "Carla Mesma Conta");
  await page.selectOption("#f-identityDocument-type", "cc");
  await page.fill("#f-identityDocument", OTHER_CC);
  await page.check("#consent");
  await page.click("#continue");
  await page.click("#sign-in");
  await page.fill("#email", email);
  await page.click("#submit");
  await expect(page.locator("#done-message")).toContainText(copy("share.wait"));
  await hook(page, "advance?minutes=255");
  await hook(page, "tick");
  const emails = (await hook(page, "emails", "GET")) as SentEmail[];
  await page.goto(confirmLinkFrom(emails, email));
  await expectSigningDone(page);
}

test("two devices sign before check-in; both signatures are on the author's list", async ({ browser }) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const [author, first, second] = await Promise.all(contexts.map((context) => context.newPage()));
    for (const page of [author!, first!, second!]) await addAuthenticator(page.context(), page);
    const slug = "duas-maquinas-mesma-conta";
    await publishSimplePetition(author!, slug, "Duas máquinas, uma conta");
    await author!.goto("/conta");
    const href = await author!.locator('a[href^="/autor/"][href$="/lista"]').first().getAttribute("href");
    await hook(author!, "batch");

    // Prepare both devices before either signs: recovery shares the identity, not browser storage.
    await first!.goto("/criar");
    await first!.click("#create-account");
    await expect(first!.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
    const recovery = (await first!.textContent("#recovery-code"))!;
    await second!.goto("/conta");
    await second!.click("#signed-out summary");
    await second!.fill("#recovery-input", recovery);
    await second!.click("#recover");
    await expect(second!.locator("#signed-in")).toBeVisible();

    // Let preparation's identified check-in finish, then leave both account/editor pages before
    // either signature. Requests still completing recovery are not part of the signing trace.
    await first!.waitForLoadState("networkidle");
    await second!.waitForLoadState("networkidle");
    await Promise.all([first!.goto(`/${slug}`), second!.goto(`/${slug}`)]);
    const identified: string[] = [];
    for (const page of [first!, second!])
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (/^\/api\/(auth|account|vault|keyring)(\/|$)/.test(path)) identified.push(path);
      });
    await signWithExistingAccount(first!, slug, "two-devices-one@example.org");
    await signWithExistingAccount(second!, slug, "two-devices-two@example.org");
    expect(identified).toEqual([]);

    await hook(author!, "batch");
    await author!.goto(`/${slug}`);
    await expect.poll(() => receivedCount(author!)).toBe(3);
    await author!.goto(href!);
    await author!.click("#extract");
    await expect(author!.locator("#pages img").first()).toBeVisible({ timeout: 60_000 });
    await expect(author!.locator("#status")).toContainText(copy("delivery.cover.included", { count: 3 }));
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
