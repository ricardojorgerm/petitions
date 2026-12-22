// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The registration options name passkey algorithms a browser may not know (ML-DSA); it must still take the request,
 * never refusing it for its algorithms. Runs in Chromium (virtual authenticator) and, with `--browser`, Firefox and
 * WebKit (no authenticator).
 */
import { expect } from "@playwright/test";
import { test, addAuthenticator } from "./support.ts";

test("a browser takes the site's passkey algorithms without refusing the request", async ({
  browserName,
  context,
  page,
}) => {
  await page.goto("/");
  if (browserName === "chromium") await addAuthenticator(context, page);
  const outcome = await page.evaluate(async () => {
    const answer = await fetch("/api/auth/register/options", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "new" }),
    });
    const { options } = (await answer.json()) as {
      options: PublicKeyCredentialCreationOptions & { challenge: string; user: { id: string } };
    };
    const bytes = (text: string) =>
      Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (character) => character.charCodeAt(0));
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 1_500);
    try {
      await navigator.credentials.create({
        signal: cancel.signal,
        publicKey: {
          ...options,
          challenge: bytes(options.challenge),
          user: { ...options.user, id: bytes(options.user.id) },
        },
      });
      return { name: "created", algorithms: options.pubKeyCredParams.map((param) => param.alg) };
    } catch (error) {
      return { name: (error as Error).name, algorithms: options.pubKeyCredParams.map((param) => param.alg) };
    }
  });
  expect(outcome.algorithms).toEqual([-48, -49, -50, -35, -8, -7, -257]);
  expect(browserName === "chromium" ? ["created"] : ["AbortError", "NotAllowedError", "created"]).toContain(
    outcome.name,
  );
});
