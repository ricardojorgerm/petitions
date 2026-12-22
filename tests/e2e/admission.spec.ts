// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect } from "@playwright/test";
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
  newPerson,
  type Person,
} from "./support.ts";

type Dump = Record<string, Record<string, unknown>[]>;
const live = (dump: Dump) => dump["identity_commitments"]!;

test.describe.serial("admission at the email step", () => {
  let author: Person;
  let signer: Person;

  test.beforeAll(async ({ browser }) => {
    author = await newPerson(browser);
    signer = await newPerson(browser);
  });
  test.afterAll(async () => {
    for (const person of [author, signer]) await person.context.close();
  });

  test("a new account takes no group place; the email link admits it and the signature goes through", async () => {
    await publishSimplePetition(author.page, "com-admissao", "Petição com admissão");
    await hook(author.page, "batch");

    const page = signer.page;
    const before = live((await hook(page, "dump", "GET")) as Dump).length;
    await page.goto("/com-admissao/assinar");
    await page.fill("#f-fullName", "Carla Nova");
    await page.selectOption("#f-identityDocument-type", "cc");
    await page.fill("#f-identityDocument", OTHER_CC);
    await page.check("#consent");
    await page.click("#continue");
    await page.click("#create-account");
    await expect(page.locator("#email")).toBeVisible();
    // The account exists, and no group entry came with it.
    expect(live((await hook(page, "dump", "GET")) as Dump)).toHaveLength(before);
    await page.fill("#email", "carla@example.org");
    const requests: { path: string; cookie: boolean; body: string }[] = [];
    page.on("request", async (request) =>
      requests.push({
        path: new URL(request.url()).pathname,
        cookie: Boolean((await request.allHeaders())["cookie"]),
        body: request.postData() ?? "",
      }),
    );
    await page.click("#submit");
    await expect(page.locator("#done-message")).toContainText(copy("share.wait"));
    const emailRequest = requests.find((request) => request.path === "/api/tickets/email")!;
    expect(emailRequest.body).toContain("admissionBlinded");

    await hook(page, "advance?minutes=255");
    await hook(page, "tick");
    const emails = (await hook(page, "emails", "GET")) as SentEmail[];
    const link = confirmLinkFrom(emails, "carla@example.org");
    expect(link.split("#")[1]!.split(".")).toHaveLength(4);
    await page.goto(link);
    await expectSigningDone(page);

    // Admitted with no cookie, and the entry names no account: one new entry.
    const admission = requests.find((request) => request.path === "/api/admissions")!;
    expect(admission.cookie).toBe(false);
    expect(admission.body).not.toContain("com-admissao");
    // Structural: from the email step through the confirmation page, nothing identified is sent.
    expect(requests.filter((request) => request.path.startsWith("/api/") && request.cookie)).toEqual([]);
    // The count moves when the slot closes; with split storage the entry reaches the main
    // database only then, so it is read after the slot in either layout.
    await hook(page, "batch");
    const after = live((await hook(page, "dump", "GET")) as Dump);
    expect(after).toHaveLength(before + 1);
    expect(after.every((row) => !("accountId" in row))).toBe(true);
    await page.goto("/com-admissao");
    await expect.poll(() => receivedCount(page)).toBe(2);
  });

  test("a later signature on this device goes at once with one passkey prompt; a recent sign-in means email", async ({
    browser,
  }) => {
    const page = signer.page;
    const authors = [await newPerson(browser), await newPerson(browser)];
    await publishSimplePetition(authors[0]!.page, "logo-a-seguir", "Petição imediata");
    await publishSimplePetition(authors[1]!.page, "pede-email", "Petição por email");
    for (const person of authors) await person.context.close();
    await hook(page, "batch");
    // The device's shared record says its last identified request was seven hours ago.
    const ageIdentified = (at: number) =>
      page.evaluate(
        (time) =>
          new Promise<void>((resolve, reject) => {
            const open = indexedDB.open("petitions", 1);
            open.onsuccess = () => {
              const transaction = open.result.transaction("device", "readwrite");
              transaction.objectStore("device").put(time, "last-identified");
              transaction.oncomplete = () => resolve();
              transaction.onerror = () => reject(transaction.error);
            };
          }),
        at,
      );
    const fill = async (slug: string, name: string) => {
      await page.goto(`/${slug}/assinar`);
      await page.fill("#f-fullName", name);
      await page.selectOption("#f-identityDocument-type", "cc");
      await page.fill("#f-identityDocument", OTHER_CC);
      await page.check("#consent");
      await page.click("#continue");
      await expect(page.locator("#step-1")).toBeHidden();
    };

    await page.goto("/");
    await ageIdentified(Date.now() - 7 * 3_600_000);
    await fill("logo-a-seguir", "Carla Nova");
    const requests: { path: string; cookie: boolean }[] = [];
    page.on("request", async (request) =>
      requests.push({ path: new URL(request.url()).pathname, cookie: Boolean((await request.allHeaders())["cookie"]) }),
    );
    signer.authenticator.resetPrompts();
    await page.click("#sign-in");
    await expectSigningDone(page);
    expect(signer.authenticator.total()).toBe(1);
    // Unlocked on the device, tickets collected anonymously, nothing identified on the way.
    expect(requests.some((request) => request.path === "/api/tickets/allowance")).toBe(true);
    expect(requests.filter((request) => request.path.startsWith("/api/") && request.cookie)).toEqual([]);
    expect(requests.some((request) => request.path.startsWith("/api/auth/"))).toBe(false);

    // Right after an identified moment, the page asks for email instead, without saying why.
    await ageIdentified(Date.now());
    await fill("pede-email", "Carla Nova");
    await page.click("#sign-in");
    await expect(page.locator("#step-3-title")).toBeFocused();
    await expect(page.locator("#email")).toBeVisible();
  });

  test("withdrawing right after an identified moment goes by email; the link sends it from the device", async () => {
    const page = signer.page;
    const before = ((await hook(page, "dump", "GET")) as Dump)["withdrawal_notices"]!.length;
    // Hidden by moderation: the withdrawal goes on without its text.
    await hook(page, "unpublish?slug=logo-a-seguir");
    await page.goto("/logo-a-seguir/retirar");
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const open = indexedDB.open("petitions", 1);
          open.onsuccess = () => {
            const transaction = open.result.transaction("device", "readwrite");
            transaction.objectStore("device").put(Date.now(), "last-identified");
            transaction.oncomplete = () => resolve();
          };
        }),
    );
    const requests: { path: string; cookie: boolean }[] = [];
    page.on("request", async (request) =>
      requests.push({ path: new URL(request.url()).pathname, cookie: Boolean((await request.allHeaders())["cookie"]) }),
    );
    signer.authenticator.resetPrompts();
    await page.click("#withdraw");
    await expect(page.locator("#status")).toContainText(copy("sign.confirmByEmail"));
    expect(signer.authenticator.total()).toBe(1);
    await page.fill("#email", "carla@example.org");
    await page.click("#withdraw-email-send");
    await expect(page.locator("#waiting-title")).toBeFocused();
    await expect(page.locator("#wait-address")).toHaveText("carla@example.org");
    await expect(page.locator("#wait-eta")).toContainText("Enviamos a ligação");
    await expect(page.locator("#waiting")).toContainText(copy("withdraw.wait.caveat"));

    await hook(page, "advance?minutes=255");
    await hook(page, "tick");
    const emails = (await hook(page, "emails", "GET")) as { to: string; text: string }[];
    const email = emails.filter((message) => message.to === "carla@example.org").at(-1)!;
    expect(email.text).not.toContain("logo-a-seguir");
    const link = /http:\/\/localhost:\d+\/retirar#\S+/.exec(email.text)![0];
    const withdrawalBodies: unknown[] = [];
    await page.route("**/api/withdrawals", (route) => {
      withdrawalBodies.push(route.request().postDataJSON());
      return withdrawalBodies.length === 1 ? route.abort("failed") : route.continue();
    });
    await page.goto(link);
    await expect(page.locator("#withdraw-retry")).toBeVisible({ timeout: 120_000 });
    expect(new URL(page.url()).hash).toBe("");
    await page.reload();
    await expect(page.locator("#done-message")).toContainText(copy("withdraw.received"), { timeout: 120_000 });
    // The lost try, the site's request for a proof of work, and the same notice sent with it.
    expect(withdrawalBodies).toHaveLength(3);
    expect(withdrawalBodies[2]).toEqual(withdrawalBodies[0]);
    // With split storage the notice reaches the main database when its slot closes.
    await hook(page, "batch");
    expect(((await hook(page, "dump", "GET")) as Dump)["withdrawal_notices"]!.length).toBe(before + 1);
    // Structural: the withdrawal pages send nothing identified, by email or at once.
    expect(requests.filter((request) => request.path.startsWith("/api/") && request.cookie)).toEqual([]);
  });

  test("deleting the account sends no removal: the group entry waits for the next renewal", async () => {
    const page = signer.page;
    const before = live((await hook(page, "dump", "GET")) as Dump).length;
    const requests: string[] = [];
    page.on("request", (request) => requests.push(new URL(request.url()).pathname));
    await page.goto("/conta#delete");
    await expect(page.locator("#signed-in")).toBeVisible();
    await page.locator("#delete summary").click();
    // Deleting asks once more, in words: declined, the account stays; accepted, it goes.
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.click("#delete-account");
    await expect(page.locator("#signed-in")).toBeVisible();
    let asked = "";
    page.once("dialog", (dialog) => {
      asked = dialog.message();
      void dialog.accept();
    });
    await page.click("#delete-account");
    await expect(page.locator("#signed-out")).toBeVisible();
    expect(asked).toContain("definitivo");
    expect(requests.some((path) => path.startsWith("/api/group/"))).toBe(false);
    expect(live((await hook(page, "dump", "GET")) as Dump)).toHaveLength(before);
  });

  test("email admission can wait with tabs closed and a second tab never waits silently for the first", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const first = await context.newPage();
    await addAuthenticator(context, first);
    await first.goto("/com-admissao/assinar");
    await first.fill("#f-fullName", "Pessoa Entre Separadores");
    await first.fill("#f-identityDocument", OTHER_CC);
    await first.check("#consent");
    await first.click("#continue");
    await first.click("#create-account");
    await first.fill("#email", "tabs-ui@example.test");
    await first.click("#submit");
    await expect(first.locator("#waiting")).toBeVisible();
    await hook(first, "advance?minutes=255");
    await hook(first, "tick");
    const emails = (await hook(first, "emails", "GET")) as SentEmail[];
    const link = confirmLinkFrom(emails, "tabs-ui@example.test");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let admissions = 0;
    await context.route("**/api/admissions", async (route) => {
      admissions++;
      if (admissions === 1) await held;
      const response = await route.fetch();
      // Production split storage returns no pre-publication private suffix.
      await route.fulfill({ response, json: { ...(await response.json()), group: null } });
    });
    let submissions = 0;
    context.on("request", (request) => {
      // A request that carries its proof of work is the one the site acts on; the try before it is only asked for one.
      if (new URL(request.url()).pathname === "/api/submissions" && request.headers()["x-work"]) submissions++;
    });
    await first.goto(link);
    await expect.poll(() => admissions).toBe(1);
    const second = await context.newPage();
    await second.goto(link);
    await expect(second.locator("#status")).toContainText("Outro separador");
    await expect(second.locator("#confirm-recovery button")).toBeVisible();
    expect(admissions).toBe(1);
    release();
    await expect(first.locator("#status")).toContainText("Pode fechar esta página");
    expect(submissions).toBe(0);
    await expect
      .poll(
        async () =>
          (await first.evaluate(() => navigator.locks.query())).held!.filter((lock) =>
            lock.name?.startsWith("petitions-confirm:"),
          ).length,
      )
      .toBe(0);
    await second.locator("#confirm-recovery button").click();
    await expect(second.locator("#status")).toContainText("Email confirmado");
    await first.close();
    await second.close();
    const resumed = await context.newPage();
    await resumed.goto(link);
    await expect(resumed.locator("#status")).toContainText("Pode fechar esta página");
    await hook(resumed, "batch");
    await resumed.locator("#confirm-recovery button").click();
    await expect(resumed.locator("#done-message")).toHaveText(copy("confirm.done"), { timeout: 120000 });
    expect(submissions).toBe(1);
    await context.close();
  });
});
