// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, type BrowserContext, type Dialog, type Page } from "@playwright/test";
import { test, addAuthenticator, hasDeviceValue, hook, type Authenticator, copy } from "./support.ts";

interface Dump {
  keyrings: { accountId: string; encryptedKeyring: string; passkeyWraps: Record<string, string>; revision: string }[];
  identity_commitments: { commitment: string }[];
  credentials: { id: string; accountId: string }[];
}

const dump = (page: Page) => hook(page, "dump", "GET") as Promise<Dump>;
const account = (page: Page) =>
  page.evaluate(async () => {
    const response = await fetch("/api/account");
    return (await response.json()) as { accountId: string; credentials: { id: string; hasWrap: boolean }[] };
  });

async function createAccount(page: Page, acceptPrompt = false): Promise<string> {
  // Accounts are made where they are needed: here, the editor's first step.
  await page.goto("/criar");
  const dialogs: string[] = [];
  const answer = (dialog: Dialog) => {
    dialogs.push(dialog.message());
    void (acceptPrompt ? dialog.accept() : dialog.dismiss());
  };
  page.on("dialog", answer);
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  page.off("dialog", answer);
  if (acceptPrompt) expect(dialogs[0]).toContain("outra conta");
  const code = (await page.textContent("#recovery-code")) ?? "";
  await page.goto("/conta");
  return code;
}

const base64url = (base64: string) => base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Exported credentials of a virtual authenticator, to put them back on a new one later. */
async function credentialsOf(authenticator: Authenticator) {
  const { credentials } = await authenticator.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: authenticator.authenticatorId,
  });
  return credentials;
}

test.describe.serial("one account, many passkeys", () => {
  let context: BrowserContext;
  let page: Page;
  let first: Authenticator;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    first = await addAuthenticator(context, page);
  });

  test("'create account' in a browser that holds another session makes a separate account and leaves the first untouched", async () => {
    await createAccount(page);
    const accountA = (await account(page)).accountId;
    const before = await dump(page);
    const keyringA = before.keyrings.find((row) => row.accountId === accountA)!;

    // The tab loses its unlock while the session cookie remains.
    await page.evaluate(() => sessionStorage.clear());
    await createAccount(page, true);
    const accountB = (await account(page)).accountId;
    expect(accountB).not.toBe(accountA);

    const after = await dump(page);
    expect(after.keyrings.find((row) => row.accountId === accountA)).toEqual(keyringA);
    expect(after.credentials.filter((row) => row.accountId === accountA)).toHaveLength(1);
    // Neither account brought a group entry: a place comes only through the email step.
    const added = after.identity_commitments.filter(
      (row) => !before.identity_commitments.some((earlier) => earlier.commitment === row.commitment),
    );
    expect(added).toHaveLength(0);
    // No entry can name an account: the table has no such column.
    expect(after.identity_commitments.every((row) => !("accountId" in row))).toBe(true);
  });

  test("a second device's passkey wraps the same master key; removal needs another passkey; the last one stays", async ({
    browser,
  }) => {
    await page.goto("/conta");
    await Promise.all([page.waitForEvent("load"), page.click("#sign-out")]);
    const recoveryCode = await createAccount(page);
    const accountId = (await account(page)).accountId;
    const [ownId] = (await account(page)).credentials.map((credential) => credential.id);
    const firstCredential = (await credentialsOf(first)).find(
      (credential) => base64url(credential.credentialId) === ownId,
    )!;
    const keyringBefore = (await dump(page)).keyrings.find((row) => row.accountId === accountId)!;

    // The second device joins with the recovery code, then makes its own passkey: one create().
    const otherContext = await browser.newContext();
    const other = await otherContext.newPage();
    const second = await addAuthenticator(otherContext, other);
    await other.goto("/conta");
    await other.click("#signed-out summary");
    await other.fill("#recovery-input", recoveryCode);
    second.resetPrompts();
    await other.click("#recover");
    await expect(other.locator("#signed-in")).toBeVisible();
    await expect.poll(() => second.total()).toBe(1);
    const [secondCredential] = await credentialsOf(second);
    // One account to the passkey manager: the same user handle on both passkeys.
    expect(secondCredential!.userHandle).toBe(firstCredential.userHandle);

    const listed = await account(other);
    expect(listed.accountId).toBe(accountId);
    expect(listed.credentials).toHaveLength(2);
    expect(listed.credentials.every((credential) => credential.hasWrap)).toBe(true);
    const keyringAfter = (await dump(page)).keyrings.find((row) => row.accountId === accountId)!;
    // The second device took its allowance slot, so the keyring was rewritten (under the same master key, as
    // the unlock below shows).
    expect(Number(keyringAfter.revision)).toBeGreaterThan(Number(keyringBefore.revision));
    expect(Object.keys(keyringAfter.passkeyWraps)).toHaveLength(2);

    // The new passkey alone unlocks the same keyring.
    await Promise.all([other.waitForEvent("load"), other.click("#sign-out")]);
    await other.click("#sign-in");
    await expect(other.locator("#signed-in")).toBeVisible();
    expect((await account(other)).accountId).toBe(accountId);

    // Removing the passkey in use needs the other one, which this device does not have: refused.
    other.once("dialog", (dialog) => void dialog.accept());
    await other.locator('.account-menu a[href="#security"]').click();
    await other
      .locator("#passkey-list li", { hasText: copy("account.passkeys.current") })
      .getByText(copy("account.passkeys.remove"))
      .click();
    await expect(other.locator("#status")).toContainText("outra chave de acesso");
    expect((await account(other)).credentials).toHaveLength(2);

    // From the first device (verified with the first passkey) the second one can go. The page shows what
    // this device knew; "Sync now" brings in the passkey added elsewhere.
    await page.goto("/conta#security");
    await page.click("#backup-now");
    await expect(page.locator("#status")).toContainText(copy("account.backup.done"));
    page.once("dialog", (dialog) => void dialog.accept());
    // Its name cannot be cleared from the vault: the passkey is removed all the same, and the list says so.
    await page.route("**/api/account/blobs/vault/passkey-names", (route) =>
      route.request().method() === "PUT" ? route.abort() : route.continue(),
    );
    await page
      .locator("#passkey-list li", { hasNotText: "a que usou para entrar" })
      .getByText(copy("account.passkeys.remove"))
      .click();
    await expect(page.locator("#status")).toContainText("removida");
    const remaining = await account(page);
    expect(remaining.credentials.map((credential) => credential.id)).toEqual([ownId]);
    await expect(page.locator("#passkey-list").getByText(copy("account.passkeys.remove"))).toHaveCount(0);
    await otherContext.close();
  });
});

test("the header and account page show a browser session and signing out drops unlocks across tabs", async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();
  await addAuthenticator(context, page);
  await page.goto("/criar");
  const header = (tab: Page) => tab.locator(".nav-account").first();
  const signedOut = (await header(page).textContent())!;
  await page.click("#create-account");
  await expect(page.locator("#recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
  const recoveryCode = (await page.locator("#recovery-code").textContent())!.trim();
  await expect(header(page)).toHaveText(copy("account.title"));
  await page.check("#recovery-saved");
  await page.click("#begin");

  // A second tab holds no open account (unlock is per tab), while the browser holds the session.
  const other = await context.newPage();
  await other.goto("/");
  await expect(header(other)).toHaveText(copy("account.title"));
  await other.goto("/conta");
  await expect(other.locator("#signed-out")).toBeVisible();
  await expect(other.locator("#status")).toContainText(copy("account.sessionOpen"));
  expect((await other.request.get("/api/account")).ok()).toBe(true);

  await page.goto("/conta");
  await expect(page.locator("#sign-out")).toBeVisible();
  // A tab opened from this one shares its unlock; a separately unlocked tab seals under its own IDB key.
  const popup = page.waitForEvent("popup");
  await page.evaluate(() => window.open("/conta"));
  const linked = await popup;
  await linked.waitForLoadState();
  expect(await linked.evaluate(() => sessionStorage.getItem("petitions-unlock"))).not.toBeNull();

  await addAuthenticator(context, other);
  await other.click("#signed-out summary");
  await other.fill("#recovery-input", recoveryCode);
  await other.click("#recover");
  await expect(other.locator("#signed-in")).toBeVisible();
  await expect(other.locator("#status")).not.toContainText("não permite abrir");
  const separateKey = (await other.evaluate(() => sessionStorage.getItem("petitions-unlock-key")))!;
  expect(separateKey).not.toBe(await page.evaluate(() => sessionStorage.getItem("petitions-unlock-key")));
  await other.goto("/ajuda");
  expect(await hasDeviceValue(other, `session-key:${separateKey}`)).toBe(true);

  await Promise.all([page.waitForEvent("load"), page.click("#sign-out")]);
  await expect(page.locator("#sign-out")).toBeHidden();
  await expect(header(page)).toHaveText(signedOut);
  await expect(header(other)).toHaveText(signedOut);
  expect((await other.request.get("/api/account")).ok()).toBe(false);
  await expect.poll(() => linked.evaluate(() => sessionStorage.getItem("petitions-unlock"))).toBeNull();
  expect(await hasDeviceValue(other, `session-key:${separateKey}`)).toBe(false);
  await other.goto("/conta");
  await expect(other.locator("#signed-out")).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes("sign")))).toEqual([]);
  await context.close();
});
