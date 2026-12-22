// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect } from "@playwright/test";
import {
  test,
  hook,
  publishSimplePetition,
  setLastIdentified,
  signByEmailFirstTime,
  copy,
  newPerson,
} from "./support.ts";

test("a member reports from the petition's page; the form starts with it, and needs an account", async ({
  browser,
}) => {
  const author = await newPerson(browser);
  await publishSimplePetition(author.page, "a-denunciar", "Petição a denunciar");

  const reporter = await newPerson(browser);
  // From the petition's page, the form names the petition and has its address.
  await reporter.page.goto("/a-denunciar");
  // The petition page offers "Denunciar esta petição" under its text (the footer link is for other pages).
  await reporter.page.getByRole("link", { name: copy("petition.report") }).click();
  await expect(reporter.page).toHaveURL(/\/denunciar\?p=a-denunciar$/);
  await expect(reporter.page.locator("main")).toContainText(copy("report.about", { title: "Petição a denunciar" }));
  await expect(reporter.page.locator("#petition")).toHaveValue(/\/a-denunciar$/);

  // Without an account on this device, the page first says what is needed and offers to create one.
  await expect(reporter.page.locator("#report-account")).toContainText(copy("report.account"));
  await expect(
    reporter.page.locator("#report-account").getByRole("link", { name: copy("report.accountLink") }),
  ).toBeVisible();
  await expect(reporter.page.locator("#report-form")).toBeHidden();
  // Saying "I have an account" opens the form; without one, nothing is sent.
  await reporter.page.click("#report-have-account");
  await reporter.page.check('input[name="reason"][value="spam"]');
  await reporter.page.fill("#details", "Parece publicidade.");
  // No copy of an account here: a sign-in would make the report wait, so the page asks before it.
  const asked = reporter.page.waitForEvent("dialog").then(async (dialog) => {
    expect(dialog.message()).toBe(copy("report.signInWait"));
    await dialog.accept();
  });
  await reporter.page.click("#report-send");
  await asked;
  await expect(reporter.page.locator("#status")).toContainText("Nenhuma chave de acesso foi usada");
  // The test database is shared by the specs: only this petition's reports count.
  const ours = async () =>
    ((await hook(reporter.page, "reports", "GET")) as { petitionSlug: string }[]).filter(
      (row) => row.petitionSlug === "a-denunciar",
    );
  expect(await ours()).toEqual([]);

  // A member (admitted with their first signature) sends it with the same work as a signature.
  await signByEmailFirstTime(reporter.page, "a-denunciar", "Rita Denunciante", "rita-denuncia@example.org");
  await hook(reporter.page, "batch");
  await reporter.page.goto("/denunciar?p=a-denunciar");
  // With an account on this device, the page does not ask for one.
  await expect(reporter.page.locator("#report-account")).toBeHidden();
  await reporter.page.check('input[name="reason"][value="spam"]');
  await reporter.page.fill("#details", "Parece publicidade.");
  // Right after the identified email step, the report would follow it: it waits, as a signature would.
  await reporter.page.click("#report-send");
  await expect(reporter.page.locator("#status")).toContainText(copy("report.later"));
  await setLastIdentified(reporter.page, 0);
  reporter.authenticator.resetPrompts();
  await reporter.page.click("#report-send");
  const done = reporter.page.locator("#report-done");
  await expect(done.or(reporter.page.locator("#status.error"))).toBeVisible({ timeout: 120_000 });
  await expect(reporter.page.locator("#status")).not.toHaveClass(/error/);
  await expect(done).toContainText(copy("report.sent"));
  await expect.poll(() => reporter.authenticator.total()).toBe(1);
  expect(await ours()).toEqual([
    expect.objectContaining({ petitionSlug: "a-denunciar", reason: "spam", details: "Parece publicidade." }),
  ]);
  for (const actor of [author, reporter]) await actor.context.close();
});
