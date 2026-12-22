// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The browser's own check of an author's passkey, in the built signing worker, for the algorithms Chromium's
 * virtual authenticator cannot make (ML-DSA and ES384; it makes only EdDSA, ES256 and RS256): the assertions are
 * made here with Node's WebCrypto. The ML-DSA verifier is fetched only once an author's passkey is ML-DSA.
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./support.ts";
import { testAssertion, testPasskey, type TestPasskeyAlgorithm } from "@petitions/test-helpers/passkeys";

const origin = "https://peticoes.example";

/** Asks the built signing worker, started as pages start it, whether an assertion made by `algorithm` verifies. */
async function verify(page: Page, algorithm: TestPasskeyAlgorithm, genuine: boolean): Promise<unknown> {
  const passkey = await testPasskey(algorithm);
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const signer = genuine ? passkey : await testPasskey(algorithm);
  const evidence = await testAssertion(signer, challenge, origin);
  return page.evaluate(
    async ({ evidence, challenge, coseKey }) => {
      const scope = globalThis as { signingWorker?: Promise<Worker> };
      const worker = await (scope.signingWorker ??= (async () => {
        const manifest = (await (await fetch("/static/build/manifest.json")).json()) as {
          entries: Record<string, { file: string; integrity: string }>;
        };
        const { file, integrity } = manifest.entries["signing-worker"]!;
        const checked = await fetch(`/static/build/${file}`, { integrity });
        return new Worker(URL.createObjectURL(await checked.blob()));
      })());
      const id = Math.random();
      const expectations = {
        challenge: Uint8Array.from(challenge),
        coseCredentialPublicKey: Uint8Array.from(coseKey),
      };
      return new Promise<unknown>((resolve) => {
        worker.addEventListener("message", (event: MessageEvent<{ id: number; result?: unknown; error?: string }>) => {
          if (event.data.id === id) resolve(event.data.result ?? event.data.error);
        });
        worker.postMessage({ id, request: { type: "verify", evidence, expectations } });
      });
    },
    { evidence, challenge: [...challenge], coseKey: [...passkey.coseKey] },
  );
}

test("the signing worker checks ML-DSA and ES384 author signatures, fetching the ML-DSA verifier only for them", async ({
  page,
}) => {
  await page.goto("/");
  const fetched: string[] = [];
  page.context().on("request", (request) => fetched.push(new URL(request.url()).pathname));

  expect(await verify(page, "ES384", true)).toBe(true);
  expect(await verify(page, "ES384", false)).toBe(false);
  expect(fetched.filter((path) => path.includes("ml-dsa-verify"))).toEqual([]);
  for (const algorithm of ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"] as const) {
    expect(await verify(page, algorithm, true)).toBe(true);
    expect(await verify(page, algorithm, false)).toBe(false);
  }
  expect(fetched.filter((path) => path.includes("ml-dsa-verify"))).toHaveLength(1);
});

test("an ML-DSA verifier file that was changed never runs, and no ML-DSA signature is verified", async ({ page }) => {
  let served = 0;
  // A verifier that would accept any signature.
  await page.context().route("**/static/build/ml-dsa-verify-*.js", (route) => {
    served++;
    return route.fulfill({
      contentType: "text/javascript",
      body: "onmessage = (event) => postMessage({ id: event.data.id, ok: true, result: true });",
    });
  });
  await page.goto("/");
  expect(await verify(page, "ML-DSA-44", false)).toBe(false);
  expect(await verify(page, "ML-DSA-44", true)).toBe(false);
  expect(await verify(page, "ES384", true)).toBe(true);
  expect(served).toBeGreaterThan(0);
});
