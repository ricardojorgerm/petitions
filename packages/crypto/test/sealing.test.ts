// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { LABELS, additionalData, aeadDecrypt, aeadEncrypt, fromHex, randomBytes, toHex, utf8 } from "../src/index.ts";
import { openBytes } from "../src/primitives/open.ts";

describe("AES-256-GCM", () => {
  it("round-trips and binds the additional data", async () => {
    const key = randomBytes(32);
    const sealed = await aeadEncrypt(key, utf8("hello"), additionalData("l", "ctx"));
    expect(new TextDecoder().decode(await aeadDecrypt(key, sealed, additionalData("l", "ctx")))).toBe("hello");
    await expect(aeadDecrypt(key, sealed, additionalData("l", "other"))).rejects.toThrow();
    await expect(aeadDecrypt(randomBytes(32), sealed, additionalData("l", "ctx"))).rejects.toThrow();
    await expect(aeadDecrypt(key, sealed.subarray(0, 10), additionalData("l", "ctx"))).rejects.toThrow(RangeError);
    await expect(aeadEncrypt(randomBytes(16), utf8("x"), new Uint8Array())).rejects.toThrow(RangeError);
  });
  it("accepts a non-extractable CryptoKey", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const sealed = await aeadEncrypt(key, utf8("x"), new Uint8Array());
    expect(await aeadDecrypt(key, sealed, new Uint8Array())).toEqual(utf8("x"));
  });
});

describe("the sealed signer record", () => {
  const vector = JSON.parse(readFileSync(new URL("./sealed-record.json", import.meta.url), "utf8")) as {
    privateKey: string;
    publicKey: string;
    versionHash: string;
    padded: string;
    ciphertext: string;
  };
  it("opens a pinned X25519 ciphertext, sealed before X-Wing, to the pinned padded bytes", async () => {
    const opened = await openBytes(
      fromHex(vector.privateKey),
      fromHex(vector.ciphertext),
      LABELS.sealRecord,
      fromHex(vector.versionHash),
    );
    expect(toHex(opened)).toBe(vector.padded);
  });
});
