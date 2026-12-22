// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The signer record against the pinned vector in `packages/crypto/test/sealed-record.json`. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LABELS, fromHex, toHex } from "@petitions/crypto";
import { generateKeyPair, openBytes } from "@petitions/crypto/open";
import { openSignerRecord, sealSignerRecord } from "../src/protocol/record.ts";

const vector = JSON.parse(
  readFileSync(new URL("../../../packages/crypto/test/sealed-record.json", import.meta.url), "utf8"),
) as {
  privateKey: string;
  publicKey: string;
  versionHash: string;
  record: { fields: { _version: 1; _signer: "guest"; _guestWithdrawalTag: string } & Record<string, unknown> };
  padded: string;
  ciphertext: string;
};

describe("the sealed signer record", () => {
  it("opens the pinned ciphertext, sealed to an X25519 key before X-Wing, to the pinned record", async () => {
    const record = await openSignerRecord(
      fromHex(vector.privateKey),
      fromHex(vector.versionHash),
      fromHex(vector.ciphertext),
    );
    expect(record).toEqual(vector.record);
  });
  it("seals the pinned record's inputs as the pinned padded bytes, to a new petition's key", async () => {
    const keys = await generateKeyPair();
    const versionHash = fromHex(vector.versionHash);
    const { record } = vector;
    const { _version, _signer, _guestWithdrawalTag: guestTag, ...fields } = record.fields;
    const sealed = await sealSignerRecord(keys.publicKey, versionHash, fields, { guestTag });
    expect(toHex(await openBytes(keys.privateKey, sealed.ciphertext, LABELS.sealRecord, versionHash))).toBe(
      vector.padded,
    );
  });
});
