// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A worker runs only from bytes that match the hash its page carries: one whose file was changed on the way never
 * runs, and what needed it fails as it does when a worker cannot be had.
 */
import { expect, type Page } from "@playwright/test";
import { test, newPerson, publishSimplePetition, copy } from "./support.ts";

/** Serves other code in place of the workers `name` matches, and tells whether any of it ever ran. */
async function changeWorkers(page: Page, name: string): Promise<{ served: string[]; ran: string[] }> {
  const served: string[] = [];
  const ran: string[] = [];
  await page.context().route("**/changed-worker-ran", (route) => {
    ran.push(route.request().url());
    return route.fulfill({ body: "" });
  });
  await page.context().route(`**/static/build/${name}-*.js`, (route) => {
    served.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: "text/javascript", body: `fetch(origin + "/changed-worker-ran");` });
  });
  return { served, ran };
}

test("a signing worker whose file was changed never runs: the signing page refuses before its form", async ({
  browser,
}) => {
  // With the workers as built, an author's account, signature and publication go through.
  const author = await newPerson(browser);
  await publishSimplePetition(author.page, "trabalhadores-conferidos", "Trabalhadores conferidos");

  const { page } = await newPerson(browser);
  const changed = await changeWorkers(page, "signing-worker");
  await page.goto("/trabalhadores-conferidos/assinar");
  await expect(page.locator("#not-logged")).toHaveText(copy("error.generic"));
  await page.check("#consent");
  await expect(page.locator("#continue")).toBeDisabled();
  expect(changed.served).not.toEqual([]);
  expect(changed.ran).toEqual([]);
});

test("an account keys worker whose file was changed never runs: no account is made", async ({ browser }) => {
  const { page } = await newPerson(browser);
  const changed = await changeWorkers(page, "layered-keys-worker");
  await page.goto("/criar");
  await page.click("#create-account");
  await expect(page.locator("#status")).toHaveText(copy("error.generic"));
  await expect(page.locator("#recovery-code")).toBeHidden();
  await page.goto("/conta");
  await expect(page.locator("#signed-out")).toBeVisible();
  expect(changed.served).toHaveLength(1);
  expect(changed.ran).toEqual([]);
});
