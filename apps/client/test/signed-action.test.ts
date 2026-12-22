// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it, vi } from "vitest";

const posts = vi.hoisted(() => [] as { path: string; body: unknown }[]);
vi.mock("../src/lib/site/api.ts", async (original) => ({
  ...(await original<typeof import("../src/lib/site/api.ts")>()),
  post: async (path: string, body: unknown) => {
    posts.push({ path, body });
    return path.endsWith("/nonce") ? { nonce: "AAEC" } : { ok: true };
  },
}));
vi.mock("../src/lib/site/page.ts", () => ({ loadedPageData: () => ({ rpId: "example.org" }) }));
vi.mock("../src/lib/account/webauthn.ts", () => ({
  getAssertion: async (challenge: Uint8Array, rpId: string) => ({
    response: { signed: [...challenge], rpId },
  }),
}));

const { signedPost } = await import("../src/lib/account/signed-action.ts");

it("sends the action with a fresh nonce and the passkey's answer to the challenge bound to it", async () => {
  posts.length = 0;
  await signedPost("/api/x/goals", { goals: [1] }, async (nonce) => Uint8Array.of(9, ...nonce));
  expect(posts).toEqual([
    { path: "/api/x/goals/nonce", body: {} },
    {
      path: "/api/x/goals",
      body: { goals: [1], nonce: "AAEC", assertion: { signed: [9, 0, 1, 2], rpId: "example.org" } },
    },
  ]);
});
