// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** WebAuthn PRF handling: view copying, opt-in PRF extension, wipe on refused registration, and device-key unlock. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptKeyring, newKeyring, randomBytes, toBase64Url } from "@petitions/crypto";
import { memoryDeviceStore, memoryWebStorage } from "./device-memory.ts";

const state = vi.hoisted(() => ({
  requested: [] as unknown[],
  output: new Uint8Array(32),
  device: new Map<string, unknown>(),
}));
vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: async ({ optionsJSON }: { optionsJSON: { extensions?: { prf?: unknown } } }) => {
    state.requested.push(optionsJSON.extensions?.prf);
    return {
      id: "credential",
      clientExtensionResults: optionsJSON.extensions?.prf ? { prf: { results: { first: state.output } } } : {},
    };
  },
  startRegistration: async () => ({
    id: "credential",
    clientExtensionResults: { prf: { enabled: true, results: { first: state.output } } },
  }),
}));
vi.mock("../src/lib/account/ceremony.ts", () => ({ ceremony: (run: () => unknown) => run() }));
vi.mock("../src/lib/site/device-store.ts", () => memoryDeviceStore(state.device));
vi.stubGlobal("sessionStorage", memoryWebStorage());

const { getAssertion, takePrf } = await import("../src/lib/account/webauthn.ts");
const { ApiError, fetchTransport, useTransport } = await import("../src/lib/site/api.ts");
const { registerPasskey } = await import("../src/lib/account/passkeys.ts");
const { unlockFromSnapshot } = await import("../src/lib/account/index.ts");

describe("WebAuthn PRF & unlock", () => {
  beforeEach(() => {
    state.requested = [];
    state.output = new Uint8Array(32).fill(7);
    state.device.clear();
  });

  it("copies exactly the PRF result view and clears extension results", () => {
    const buffer = Uint8Array.of(9, 1, 2, 3, 8);
    const response = { clientExtensionResults: { prf: { results: { first: new DataView(buffer.buffer, 1, 3) } } } };
    const result = takePrf(response);
    expect(result.output).toEqual(Uint8Array.of(1, 2, 3));
    expect(result.enabled).toBe(true);
    expect(response.clientExtensionResults).not.toHaveProperty("prf");
    buffer.fill(0);
    expect(result.output).toEqual(Uint8Array.of(1, 2, 3));
  });

  it("requests and returns PRF output only when asked, and wipes it on refused registration", async () => {
    const plain = await getAssertion(new Uint8Array(32), "peticoes.test");
    expect(plain.prfOutput).toBeUndefined();
    expect(state.requested).toEqual([undefined]);
    const unlocking = await getAssertion(new Uint8Array(32), "peticoes.test", [], { prf: true });
    expect(unlocking.prfOutput).toEqual(new Uint8Array(32).fill(7));

    // Watch the wipe without leaving a global monkey-patch behind.
    let wiped = false;
    const fill = Uint8Array.prototype.fill;
    Uint8Array.prototype.fill = function (this: Uint8Array, ...args: Parameters<Uint8Array["fill"]>) {
      if (this.length === 32 && args[0] === 0 && this.some((byte) => byte === 7)) wiped = true;
      return fill.apply(this, args);
    };
    useTransport({
      async request(path) {
        if (path === "/api/auth/register/options") return { nonce: "n", options: { challenge: "c" } };
        throw new ApiError("registration-invalid", "", 400);
      },
    });
    try {
      await expect(registerPasskey("add")).rejects.toMatchObject({ code: "registration-invalid" });
    } finally {
      useTransport(fetchTransport);
      Uint8Array.prototype.fill = fill;
    }
    expect(wiped).toBe(true);
  });

  it("keeps a passkey's wrap known when the device's own key opened the account without hitting the network", async () => {
    const accountId = "account";
    const amk = randomBytes(32);
    state.device.set(`amk:${accountId}`, toBase64Url(amk));
    const requests: string[] = [];
    useTransport({
      async request(path) {
        requests.push(path);
        throw new Error("offline");
      },
    });
    try {
      const unlocked = await unlockFromSnapshot(
        {
          accountId,
          credentialId: "passkey",
          credentialPublicKey: null,
          encryptedKeyring: toBase64Url(await encryptKeyring(amk, accountId, newKeyring())),
          wrap: toBase64Url(randomBytes(48)),
          revision: 1,
        },
        undefined,
      );
      expect(unlocked.prfWrapped).toBe(true);
      expect(state.device.has(`amk:${accountId}`)).toBe(true);
      expect(requests).toEqual([]);
    } finally {
      useTransport(fetchTransport);
    }
  });
});
