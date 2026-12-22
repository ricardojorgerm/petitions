// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Custom-element address block: lazy-load retry on lost script, box layout, client validation, and saved-detail restore. */
import { expect, type Page } from "@playwright/test";
import { test, copy, OTHER_CC, publishSimplePetition, setLastIdentified, newPerson } from "./support.ts";

const box = (page: Page, part: string, form = "f") => page.locator(`#${form}-postalAddress-${part}`);

test("address-block lazy-loads after a lost script, validates before submit, and restores saved details", async ({
  browser,
}) => {
  const author = await newPerson(browser);
  await publishSimplePetition(author.page, "morada-um", "Petição que pede a morada", {
    chooseFields: (page) => page.check('input[name="field"][value="postalAddress"]'),
  });

  const signer = await newPerson(browser);
  const page = signer.page;
  // First script fetch fails: focusing into the form retries the chunk and upgrades the address boxes.
  await page.route("**/address-block-*.js", (route) => route.abort(), { times: 1 });
  const lost = page.waitForEvent("requestfailed", (request) => request.url().includes("address-block-"));
  await page.goto("/morada-um/assinar");
  await lost;
  await page.focus("#f-fullName");
  await expect(box(page, "country")).toHaveValue("Portugal");
  await expect(page.locator("#record-form textarea")).toHaveCount(0);

  await page.fill("#f-fullName", "Sofia Morada");
  await page.selectOption("#f-identityDocument-type", "cc");
  await page.fill("#f-identityDocument", OTHER_CC);
  await box(page, "postcode").fill("1000-001");
  await page.check("#consent");
  await page.click("#continue");
  await expect(page.locator("#status")).toContainText(copy("fields.address.incomplete"));
  await expect(box(page, "town")).toBeFocused();

  await box(page, "town").fill("Lisboa");
  await page.getByRole("checkbox", { name: /Guardar os meus dados/ }).check();
  await page.click("#continue");
  await page.click("#create-account");
  await page.fill("#email", "sofia.morada@example.org");
  await page.click("#submit");
  await expect(page.locator("#done-message")).toContainText(copy("share.wait"));

  await setLastIdentified(page, 0);
  await page.goto("/morada-um/assinar");
  await expect(box(page, "postcode")).toHaveValue("1000-001");
  await expect(box(page, "town")).toHaveValue("Lisboa");
  for (const actor of [author, signer]) await actor.context.close();
});
