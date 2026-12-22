// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Sealing on Node, where the package picks the engine's own primitives by itself. Node 26.10+ has both; Node 24 has
 * ChaCha20-Poly1305 only, so there the X-Wing checks are skipped and the fallback is what runs.
 */
import { readFileSync } from "node:fs";
import { XWing } from "@hpke/hybridkem-x-wing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPair, openBytes } from "../src/open/index.ts";
import { concatBytes, fromHex, toHex, utf8 } from "../src/primitives/index.ts";

const VECTORS = JSON.parse(readFileSync(new URL("./open/xwing-draft-vectors.json", import.meta.url), "utf8")) as {
  sk: string;
  pk: string;
  ct: string;
  ss: string;
}[];
/** Format version 1, suite 1: what begins every X-Wing key and record. */
const X_WING_DESCRIPTOR = Uint8Array.of(1, 1);

/** WebCrypto's X-Wing, as the engines that have it name it. */
const subtle = crypto.subtle as unknown as {
  importKey(
    format: string,
    key: Uint8Array,
    algorithm: string,
    extractable: boolean,
    usages: string[],
  ): Promise<CryptoKey>;
  decapsulateBits(algorithm: string, key: CryptoKey, ciphertext: Uint8Array): Promise<ArrayBuffer>;
  generateKey(algorithm: string, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
};
const engineHasXWing = await subtle.generateKey("MLKEM768-X25519", false, ["encapsulateBits", "decapsulateBits"]).then(
  () => true,
  () => false,
);

/** Seals to a fresh pair and to each draft vector's, through a fresh copy of the package (it picks its cipher once). */
async function sealAndOpenEach() {
  vi.resetModules();
  const { sealBytes } = await import("../src/primitives/index.ts");
  for (const recipient of [
    await generateKeyPair(),
    ...VECTORS.map((vector) => ({
      privateKey: concatBytes(X_WING_DESCRIPTOR, fromHex(vector.sk)),
      publicKey: concatBytes(X_WING_DESCRIPTOR, fromHex(vector.pk)),
    })),
  ]) {
    const sealed = await sealBytes(recipient.publicKey, utf8("record"), "info", utf8("aad"));
    expect(sealed.length).toBe(2 + 1120 + 6 + 16);
    expect(await openBytes(recipient.privateKey, sealed, "info", utf8("aad"))).toEqual(utf8("record"));
    await expect(openBytes(recipient.privateKey, sealed, "info", utf8("other"))).rejects.toThrow();
  }
  await expect(sealBytes(new Uint8Array(32), utf8("record"), "info")).rejects.toThrow();
}

afterEach(() => vi.restoreAllMocks());

describe("sealing with the engine's own primitives", () => {
  it("seals with the portable code on an engine without them, and those records open", async () => {
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(new DOMException("unsupported", "NotSupportedError"));
    const encrypt = vi.spyOn(crypto.subtle, "encrypt");
    await sealAndOpenEach();
    expect(encrypt).not.toHaveBeenCalled();
  });

  it("seals records the portable opener opens, using the engine where it can", async () => {
    const encapsulate = engineHasXWing
      ? vi.spyOn(crypto.subtle as unknown as { encapsulateBits(): unknown }, "encapsulateBits")
      : undefined;
    await sealAndOpenEach();
    // The probe's one, then one per record.
    if (encapsulate) expect(encapsulate).toHaveBeenCalledTimes(1 + 4);
  });

  it.runIf(engineHasXWing)("decapsulates the draft's encapsulations with the engine's X-Wing", async () => {
    for (const vector of VECTORS) {
      const key = await subtle.importKey("raw-seed", fromHex(vector.sk), "MLKEM768-X25519", false, ["decapsulateBits"]);
      expect(toHex(new Uint8Array(await subtle.decapsulateBits("MLKEM768-X25519", key, fromHex(vector.ct))))).toBe(
        vector.ss,
      );
      const portable = new XWing();
      const { enc, sharedSecret } = await portable.encap({
        recipientPublicKey: await portable.deserializePublicKey(fromHex(vector.pk)),
      });
      expect(await subtle.decapsulateBits("MLKEM768-X25519", key, new Uint8Array(enc))).toEqual(sharedSecret);
    }
  });
});
