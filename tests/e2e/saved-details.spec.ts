// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect } from "@playwright/test";
import {
  test,
  hook,
  OTHER_CC,
  publishSimplePetition,
  copy,
  type SentEmail,
  confirmLinkFrom,
  expectSigningDone,
  newPerson,
} from "./support.ts";

test("details kept while signing stay on the device, fill the next form, and are never sent beside the signature", async ({
  browser,
}) => {
  const first = await newPerson(browser);
  await publishSimplePetition(first.page, "guardar-um", "Primeira petição com dados guardados");
  const second = await newPerson(browser);
  await publishSimplePetition(second.page, "guardar-dois", "Segunda petição com dados guardados");

  const signer = await newPerson(browser);
  const vaultWrites: string[] = [];
  signer.page.on("request", (request) => {
    if (request.url().includes("/api/account/blobs/vault/details")) vaultWrites.push(request.method());
  });
  await signer.page.goto("/guardar-um/assinar");
  await signer.page.fill("#f-fullName", "Sofia Guardada");
  await signer.page.selectOption("#f-identityDocument-type", "cc");
  await signer.page.fill("#f-identityDocument", OTHER_CC);
  // A first visit offers nothing to sign in to; the box says how the details are kept.
  await expect(signer.page.locator("#returning")).toBeHidden();
  await expect(signer.page.locator("#save-details-help")).toContainText("trancados");
  await signer.page.getByRole("checkbox", { name: /Guardar os meus dados/ }).check();
  await signer.page.check("#consent");
  await signer.page.click("#continue");
  await signer.page.click("#create-account");
  await signer.page.fill("#email", "sofia@example.org");
  await signer.page.click("#submit");
  await expect(signer.page.locator("#done-message")).toContainText(copy("share.wait"));
  await hook(signer.page, "advance?minutes=255");
  await hook(signer.page, "tick");
  const emails = (await hook(signer.page, "emails", "GET")) as SentEmail[];
  await signer.page.goto(confirmLinkFrom(emails, "sofia@example.org"));
  await expectSigningDone(signer.page);
  // The vault is not written anywhere near the signature.
  expect(vaultWrites).toEqual([]);

  // The next petition's form is filled from the device's copy, with no request for it.
  await signer.page.goto("/guardar-dois/assinar");
  await expect(signer.page.locator("#f-fullName")).toHaveValue("Sofia Guardada");
  await expect(signer.page.locator("#save-details")).toBeChecked();
  expect(vaultWrites).toEqual([]);
  // Signed in, and the menu says so. The one thing left, the box saying the details are theirs, is marked.
  await expect(signer.page.locator("#nav-account")).toHaveText(copy("account.title"));
  await expect(signer.page.locator("#consent-next")).toBeVisible();
  // A next step, not a mistake: nothing on the page says the form is invalid.
  await expect(signer.page.locator("#consent")).not.toHaveAttribute("aria-invalid");
  await expect(signer.page.locator("#consent")).toHaveClass(/next-step/);
  await expect(signer.page.locator(".field-error")).toHaveCount(0);
  await expect(signer.page.locator("#continue-why")).toBeHidden();
  await signer.page.check("#consent");
  await expect(signer.page.locator("#consent-next")).toBeHidden();
  await expect(signer.page.locator("#consent")).not.toHaveAttribute("aria-invalid");
  // A tab signed in earlier still confirms with its passkey, but has no account to choose or create.
  await signer.page.click("#continue");
  await expect(signer.page.locator("#sign-in")).toHaveText(copy("sign.confirmPasskey"));
  await expect(signer.page.locator("#create-account")).toBeHidden();

  // A new visit on this device, after the browser's session ended (the menu would still show an open one):
  // signing in comes first, fills the form, and that prompt also signs.
  await signer.page.evaluate(() => {
    sessionStorage.clear();
    localStorage.removeItem("petitions-session");
  });
  await signer.page.reload();
  await expect(signer.page.locator("#f-fullName")).toHaveValue("");
  await expect(signer.page.locator("#returning")).toBeVisible();
  await expect(signer.page.locator("#nav-account")).toHaveText(copy("account.signIn"));
  signer.authenticator.resetPrompts();
  await signer.page.getByRole("button", { name: copy("sign.prefill") }).click();
  await expect(signer.page.locator("#f-fullName")).toHaveValue("Sofia Guardada");
  await expect(signer.page.locator("#status")).toContainText(copy("sign.prefilled"));
  await expect(signer.page.locator("#returning")).toBeHidden();
  // Signing in on this page changes the menu at once.
  await expect(signer.page.locator("#nav-account")).toHaveText(copy("account.title"));
  await expect(signer.page.locator("#consent-next")).toBeVisible();
  await signer.page.check("#consent");
  await signer.page.click("#continue");
  await expect(signer.page.locator("#account-choices")).toBeHidden();
  // Already confirmed on this page: the step does not ask again, it says it is signing.
  await expect(signer.page.locator("#step-2-title")).toHaveText(copy("sign.step2.signing"));
  // The route the site picks (now or by email) is reached without asking for the passkey again.
  await expect(signer.page.locator("#step-3:visible, #done:visible")).toBeVisible({ timeout: 120_000 });
  expect(signer.authenticator.total()).toBe(1);
  expect(vaultWrites).toEqual([]);

  // This tab's unlock came from the device's copy, with nothing identified sent: on the create page, with no
  // session, that is not an error. The page starts from signing in.
  await signer.context.clearCookies();
  await signer.page.goto("/criar");
  await expect(signer.page.locator("#sign-in")).toBeVisible();
  await expect(signer.page.locator("#prepare-account")).toBeHidden();
  await expect(signer.page.locator("#status")).not.toContainText(copy("error.session-needed"));
  await expect(signer.page.locator("#nav-account")).toHaveText(copy("account.signIn"));
  for (const actor of [first, second, signer]) await actor.context.close();
});
