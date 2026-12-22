// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import type { ChildProcess } from "node:child_process";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { test, addAuthenticator, hook, publishSimplePetition, signByEmailFirstTime, startInstance } from "./support.ts";

type Dump = Record<string, Record<string, unknown>[]>;

// On an instance of its own: a renewal changes the group every later signer would join.
test.describe.serial("group renewal in the browser", () => {
  let server: ChildProcess;
  let authorContext: BrowserContext;
  let signerContext: BrowserContext;
  let author: Page;
  let signer: Page;

  test.beforeAll(async ({ browser }) => {
    const instance = await startInstance("localhost");
    server = instance.server;
    authorContext = await browser.newContext({ baseURL: instance.origin });
    author = await authorContext.newPage();
    await addAuthenticator(authorContext, author, { prf: true });
    signerContext = await browser.newContext({ baseURL: instance.origin });
    signer = await signerContext.newPage();
    await addAuthenticator(signerContext, signer, { prf: true });
  });
  test.afterAll(async () => {
    await authorContext.close();
    await signerContext.close();
    server.kill("SIGTERM");
  });

  test("a member's device moves its identity into the new group from the account page, never from a signing page", async () => {
    await publishSimplePetition(author, "renovacao", "Petição antes da renovação");
    await hook(author, "batch");
    await signByEmailFirstTime(signer, "renovacao", "Rita Antiga", "rita-renovacao@example.org");
    await hook(signer, "batch");
    const commitments = () => hook(signer, "dump", "GET").then((dump) => (dump as Dump)["identity_commitments"]!);
    const before = await commitments();

    expect(await hook(signer, "renew?days=30")).toMatchObject({ ok: true, value: { groupId: "members.2" } });
    await hook(signer, "batch"); // the renewal's log entry is public once its slot closes

    const requests: { path: string; cookie: Promise<boolean>; body: string; work: boolean }[] = [];
    signer.on("request", (request) =>
      requests.push({
        path: new URL(request.url()).pathname,
        cookie: request.allHeaders().then(
          (headers) => Boolean(headers["cookie"]),
          () => false,
        ),
        body: request.postData() ?? "",
        // A request that carries its proof of work is the one the site acts on; the try before it is only asked for one.
        work: Boolean(request.headers()["x-work"]),
      }),
    );
    // A signing page sends no move, even with the account open in this tab. The page's timers run ahead by two
    // seconds instead of waiting them out: whatever it would do after a delay, it has done.
    await signer.clock.install();
    await signer.goto("/renovacao/assinar");
    await expect(signer.locator("h1")).toBeVisible();
    await signer.clock.fastForward(2_000);
    expect(requests.filter((request) => request.path === "/api/migrations")).toEqual([]);

    // The account page, on unlock: one move in the background, with no cookie and nothing about the account.
    await signer.goto("/conta");
    await expect(signer.locator("#signed-in")).toBeVisible();
    await expect
      .poll(() => requests.filter((request) => request.path === "/api/migrations" && request.work).length)
      .toBe(1);
    const move = requests.find((request) => request.path === "/api/migrations" && request.work)!;
    expect(await move.cookie).toBe(false);
    const body = JSON.parse(move.body) as { groupId: string; commitment: string };
    expect(body.groupId).toBe("members.2");
    // The same commitment, now in both generations, once its slot closes (split storage holds it until then).
    await hook(signer, "batch");
    const after = await commitments();
    const own = after.filter((row) => row["commitment"] === body.commitment).map((row) => row["groupId"]);
    expect(own.sort()).toEqual(["members", "members.2"]);
    expect(before.some((row) => row["commitment"] === body.commitment && row["groupId"] === "members")).toBe(true);

    // Once moved, a later unlock sends nothing.
    await signer.reload();
    await expect(signer.locator("#signed-in")).toBeVisible();
    await signer.clock.fastForward(2_000);
    expect(requests.filter((request) => request.path === "/api/migrations" && request.work)).toHaveLength(1);
  });
});
