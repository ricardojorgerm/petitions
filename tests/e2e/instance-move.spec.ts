// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Moving an instance (docs/instance-export-import.md): data exported from one instance and imported into a fresh
 * database on ANOTHER origin and relying-party id must work there. Passkeys cannot move across relying-party ids,
 * so the author recovers the account with the recovery code.
 */
import type { ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { GENESIS_HASH, LABELS, chainHash, toHex, utf8 } from "@petitions/crypto";
import {
  test,
  hook,
  publishSimplePetition,
  receivedCount,
  signByEmailFirstTime,
  copy,
  startInstance,
  newPerson,
} from "./support.ts";

async function useRecoveryCode(page: Page, code: string) {
  await page.goto("/conta");
  await page.click("#recover-account summary");
  await page.fill("#recovery-input", code);
  await page.click("#recover");
}

interface LogPage {
  entries: { seq: number; kind: string; payload: string; entryHash: string }[];
}

/** The public log as a verifier reads it: every entry chains from the one before. Returns the entry hashes. */
async function verifiedLog(page: Page): Promise<string[]> {
  const log = (await (await page.request.get("/api/transparency?page=0")).json()) as LogPage;
  let previous: Uint8Array = GENESIS_HASH;
  const hashes: string[] = [];
  for (const [index, entry] of log.entries.entries()) {
    expect(entry.seq).toBe(index + 1);
    previous = await chainHash(LABELS.transparencyLog, previous, utf8(entry.payload));
    expect(toHex(previous)).toBe(entry.entryHash);
    hashes.push(entry.entryHash);
  }
  return hashes;
}

test.describe.serial("an instance moved to another domain", () => {
  let second: ChildProcess | undefined;
  let moved = "";
  let recoveryCode = "";
  let receivedBefore = 0;
  let logBefore: string[] = [];
  let firstOrigin = "";

  test.afterAll(() => {
    second?.kill("SIGTERM");
  });

  test("data made on the first instance exports coherent, and imports into a fresh instance on another origin", async ({
    browser,
  }) => {
    const author = await newPerson(browser);
    recoveryCode = await publishSimplePetition(author.page, "mudar-de-casa", "Petição que muda de casa");
    firstOrigin = new URL(author.page.url()).origin;

    const member = await newPerson(browser);
    await signByEmailFirstTime(member.page, "mudar-de-casa", "Maria Assinante", "maria@example.test");

    // A decision in the log: an automated check hides another petition and a person has yet to review it.
    const other = await newPerson(browser);
    await publishSimplePetition(other.page, "para-ocultar", "Petição para ocultar");
    expect(await hook(other.page, "automated-hide?slug=para-ocultar")).toMatchObject({ ok: true });
    await hook(author.page, "batch");

    await author.page.goto("/mudar-de-casa");
    receivedBefore = await receivedCount(author.page);
    logBefore = await verifiedLog(author.page);
    expect(logBefore.length).toBeGreaterThan(3);

    const directory = join(mkdtempSync(join(tmpdir(), "petitions-move-")), "archive");
    const exported = (await hook(author.page, `export?dir=${encodeURIComponent(directory)}`)) as {
      findings: string[];
      secret: string;
      now: string;
    };
    expect(exported.findings).toEqual([]);

    // The second instance: another host name (so another relying-party id), the same secret and clock.
    const instance = await startInstance("moved.localhost", {
      E2E_IMPORT_ARCHIVE: directory,
      E2E_SERVER_SECRET: exported.secret,
      E2E_CLOCK_NOW: exported.now,
    });
    second = instance.server;
    moved = instance.origin;
    expect(new URL(moved).origin).not.toBe(firstOrigin);
  });

  test("the petition is there, was signed on the other origin and still verifies; a new person can sign it", async ({
    browser,
  }) => {
    const visitor = await newPerson(browser, { baseURL: moved });
    await visitor.page.goto("/mudar-de-casa");
    await expect(visitor.page.getByRole("heading", { name: "Petição que muda de casa" })).toBeVisible();
    expect(await receivedCount(visitor.page)).toBe(receivedBefore);
    // The decision came along: the hidden petition is not public here either.
    expect((await visitor.page.goto("/para-ocultar"))?.status()).toBe(404);

    // The publication evidence records the first origin; the check does not depend on where this is served.
    const document = (await (await visitor.page.request.get("/mudar-de-casa/documento.json")).json()) as {
      publishEvidence: { assertion: { clientDataJSON: string } };
    };
    const recorded = JSON.parse(
      Buffer.from(document.publishEvidence.assertion.clientDataJSON, "base64url").toString(),
    ) as { origin: string };
    expect(recorded.origin).toBe(firstOrigin);
    expect(recorded.origin).not.toBe(moved);

    // Signing runs the same check in the browser before anything is sealed, then goes through.
    const signer = await newPerson(browser, { baseURL: moved });
    await signByEmailFirstTime(signer.page, "mudar-de-casa", "Rui Novo", "rui@example.test");
    // The public count advances at slot boundaries; the hook closes the slot.
    await hook(visitor.page, "batch");
    await visitor.page.goto("/mudar-de-casa");
    expect(await receivedCount(visitor.page)).toBe(receivedBefore + 1);
  });

  test("the logs verify and extend the first instance's, entry for entry", async ({ browser }) => {
    const verifier = await newPerson(browser, { baseURL: moved });
    const after = await verifiedLog(verifier.page);
    expect(after.slice(0, logBefore.length)).toEqual(logBefore);
  });

  test("the author recovers the account with the recovery code on the new domain and the text still checks out", async ({
    browser,
  }) => {
    const author = await newPerson(browser, { baseURL: moved });
    await useRecoveryCode(author.page, recoveryCode);
    await expect(author.page.locator("#signed-in")).toBeVisible();
    // The old passkey cannot exist here; recovery registered a new one for this relying-party id.
    await expect.poll(() => author.authenticator.prompts.creates).toBe(1);
    await expect(author.page.locator("#petition-list")).toContainText("Petição que muda de casa");
    await expect(author.page.locator("#petition-list")).toContainText(copy("account.petitions.intact"));
  });

  test("administration works: the hidden petition waits in the queue and a new administrator code hands over", async ({
    browser,
  }) => {
    const admin = await newPerson(browser, { baseURL: moved });
    const { code } = (await hook(admin.page, "admin-code")) as { code: string };
    await useRecoveryCode(admin.page, code);
    await admin.page.getByRole("button", { name: copy("admin.setup.button") }).click();
    await expect(admin.page.locator("#admin .recovery-code")).toHaveText(/^[A-Z2-7]{4}-/);
    await admin.page.goto("/conta");
    await expect(admin.page.locator("#admin-panel-queue")).toContainText("Petição para ocultar");
  });
});
