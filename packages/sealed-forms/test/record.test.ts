// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { isSealedRecord, RecordError, sealedRecordLength, sealJson, sealRecord } from "../src/index.ts";
import { generateKeyPair, openBytes, openJson, openRecord } from "../src/open/index.ts";
import { canonicalBytes, concatBytes, sealBytes, toHex, utf8 } from "../src/primitives/index.ts";
import { pad } from "../src/record-format.ts";

const label = "example/record/v1";
const versionHash = utf8("a version of the form, 32 bytes!");

describe("the sealed record", () => {
  it("pads the canonical record to a multiple of 256 bytes and opens it back", async () => {
    const keys = await generateKeyPair();
    const record = { v: 1 as const, versionHash: toHex(versionHash), fields: { name: "Ana" } };
    const sealed = await sealRecord(keys.publicKey, record, label);
    const padded = await openBytes(keys.privateKey, sealed, label, versionHash);
    const json = canonicalBytes(record);
    expect(padded.length % 256).toBe(0);
    expect(padded.subarray(0, json.length)).toEqual(json);
    expect(padded[json.length]).toBe(0x80);
    expect(await openRecord(keys.privateKey, sealed, label, versionHash)).toEqual(record);
  });
  it("says how long a record sealed now is, the shortest holding one block", async () => {
    const keys = await generateKeyPair();
    for (const fields of [{}, { name: "Ana".repeat(200) }]) {
      const record = { v: 1 as const, versionHash: toHex(versionHash), fields };
      const sealed = await sealRecord(keys.publicKey, record, label);
      expect(sealedRecordLength(canonicalBytes(record).length)).toBe(sealed.length);
    }
    expect(sealedRecordLength(0)).toBe(1394);
  });
  it("accepts a sealed record up to a maximum, and refuses a wrong length, an unknown descriptor or a longer one", async () => {
    const keys = await generateKeyPair();
    for (const fields of [{}, { name: "Ana".repeat(200) }]) {
      const sealed = await sealRecord(keys.publicKey, { v: 1, versionHash: toHex(versionHash), fields }, label);
      expect([isSealedRecord(sealed, sealed.length), isSealedRecord(sealed, sealed.length - 1)]).toEqual([true, false]);
      const versionTwo = Uint8Array.from(sealed);
      versionTwo[0] = 2;
      const unknownSuite = Uint8Array.from(sealed);
      unknownSuite[1] = 2;
      // Even without its descriptor, an X-Wing record has the wrong length for X25519.
      for (const wrong of [
        sealed.subarray(1),
        sealed.subarray(2),
        concatBytes(sealed, Uint8Array.of(0)),
        versionTwo,
        unknownSuite,
      ])
        expect(isSealedRecord(wrong, 16_384)).toBe(false);
    }
    expect(isSealedRecord(new Uint8Array(0), 16_384)).toBe(false);
  });
  it("reads a record without a descriptor as X25519, whatever its first bytes", () => {
    // An X25519 record contains a 32-byte encapsulated key, padded blocks and the tag.
    for (const bare of [new Uint8Array(32 + 256 + 16), new Uint8Array(32 + 512 + 16).fill(1)])
      expect(isSealedRecord(bare, 16_384)).toBe(true);
    expect(isSealedRecord(new Uint8Array(32 + 16), 16_384)).toBe(false);
  });
  it("seals only the envelope's members, so what it seals always opens", async () => {
    const keys = await generateKeyPair();
    // A caller's object can carry more than the envelope, and write the hash in capitals.
    const shown = { v: 1 as const, versionHash: toHex(versionHash).toUpperCase(), fields: { name: "Ana" }, title: "x" };
    const sealed = await sealRecord(keys.publicKey, shown, label);
    expect(await openRecord(keys.privateKey, sealed, label, versionHash)).toEqual({
      v: 1,
      versionHash: toHex(versionHash),
      fields: { name: "Ana" },
    });
    const notFields = {
      v: 1 as const,
      versionHash: toHex(versionHash),
      fields: [] as unknown as Record<string, unknown>,
    };
    await expect(sealRecord(keys.publicKey, notFields, label)).rejects.toMatchObject({ code: "envelope" });
  });
  it("adds a whole block when the record fills one exactly", async () => {
    const keys = await generateKeyPair();
    const base = canonicalBytes({ v: 1, versionHash: toHex(versionHash), fields: { note: "" } }).length;
    const record = { v: 1 as const, versionHash: toHex(versionHash), fields: { note: "x".repeat(256 - base) } };
    const padded = await openBytes(
      keys.privateKey,
      await sealRecord(keys.publicKey, record, label),
      label,
      versionHash,
    );
    expect(padded.length).toBe(512);
  });
  it("refuses bad padding and another version with a code", async () => {
    const keys = await generateKeyPair();
    const unpadded = await sealBytes(
      keys.publicKey,
      canonicalBytes({ versionHash: toHex(versionHash) }),
      label,
      versionHash,
    );
    await expect(openRecord(keys.privateKey, unpadded, label, versionHash)).rejects.toMatchObject({
      name: "RecordError",
      code: "padding",
    });
    const trailing = await sealBytes(keys.publicKey, Uint8Array.of(0x7b, 0x7d, 0x80, 0, 1), label, versionHash);
    await expect(openRecord(keys.privateKey, trailing, label, versionHash)).rejects.toBeInstanceOf(RecordError);
    // Only the writer's padding: a marker with no block after it, or a block more than needed, is refused.
    const json = canonicalBytes({ v: 1, versionHash: toHex(versionHash), fields: {} });
    const markerOnly = Uint8Array.from([...json, 0x80]);
    const longer = new Uint8Array(512);
    longer.set(pad(json));
    for (const bytes of [markerOnly, longer]) {
      const sealed = await sealBytes(keys.publicKey, bytes, label, versionHash);
      await expect(openRecord(keys.privateKey, sealed, label, versionHash)).rejects.toMatchObject({ code: "padding" });
    }
    const other = { v: 1, versionHash: toHex(utf8("another version of the form, 32")), fields: {} };
    const moved = await sealBytes(keys.publicKey, pad(canonicalBytes(other)), label, versionHash);
    await expect(openRecord(keys.privateKey, moved, label, versionHash)).rejects.toMatchObject({ code: "version" });
  });
  it("lets the opening's own error through for another key", async () => {
    const keys = await generateKeyPair();
    const sealed = await sealRecord(keys.publicKey, { v: 1, versionHash: toHex(versionHash), fields: {} }, label);
    const refused = openRecord((await generateKeyPair()).privateKey, sealed, label, versionHash);
    await expect(refused).rejects.toThrow();
    await expect(refused).rejects.not.toBeInstanceOf(RecordError);
  });
  it("refuses what is not an envelope of exactly three keys, before the version", async () => {
    const keys = await generateKeyPair();
    const hex = toHex(versionHash);
    const padded = (value: unknown) => pad(canonicalBytes(value));
    for (const value of [
      { v: 2, versionHash: hex, fields: {} },
      { v: 1, versionHash: hex, fields: {}, day: "2026-11-22" },
      { v: 1, versionHash: hex },
      { v: 1, versionHash: 7, fields: {} },
      { v: 1, versionHash: hex, fields: [] },
      { v: 1, versionHash: hex, fields: null },
      { v: 1, versionHash: "another", fields: "x" },
      [1, hex, {}],
      null,
    ]) {
      const sealed = await sealBytes(keys.publicKey, padded(value), label, versionHash);
      await expect(openRecord(keys.privateKey, sealed, label, versionHash)).rejects.toMatchObject({ code: "envelope" });
    }
  });
  it("refuses what opens and unpads but is not UTF-8 or not JSON as no envelope", async () => {
    const keys = await generateKeyPair();
    for (const bytes of [Uint8Array.of(0x7b, 0xff, 0x7d), utf8('{"v":1,')]) {
      const sealed = await sealBytes(keys.publicKey, pad(bytes), label, versionHash);
      await expect(openRecord(keys.privateKey, sealed, label, versionHash)).rejects.toMatchObject({
        name: "RecordError",
        code: "envelope",
      });
    }
  });
});

describe("sealed JSON", () => {
  it("seals canonical JSON under a label and version, refusing other labels, versions or keys", async () => {
    const keys = await generateKeyPair();
    const version = utf8("one version");
    const value = { b: [1, "two"], a: null };
    const sealed = await sealJson(keys.publicKey, value, "example/meta/v1", version);
    expect(await openBytes(keys.privateKey, sealed, "example/meta/v1", version)).toEqual(canonicalBytes(value));
    expect(await openJson(keys.privateKey, sealed, "example/meta/v1", version)).toEqual(value);
    await expect(openJson(keys.privateKey, sealed, "example/notice/v1", version)).rejects.toThrow();
    await expect(openJson(keys.privateKey, sealed, "example/meta/v1", utf8("another"))).rejects.toThrow();
    await expect(openJson((await generateKeyPair()).privateKey, sealed, "example/meta/v1", version)).rejects.toThrow();
  });
});
