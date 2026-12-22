// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { creatorChallenge, verifyCreator, type CreatorVerifier } from "../../src/signed/index.ts";
import { bytesEqual } from "../../src/primitives/index.ts";

const label = "example/creator/v1";
const versionHash = new Uint8Array(32).fill(7);
const bound = new Uint8Array(32).fill(9);

describe("verifyCreator", () => {
  it("asks the verifier about the creator challenge it derives, and answers what the verifier says", async () => {
    const expected = await creatorChallenge(label, versionHash, bound);
    const seen: Uint8Array[] = [];
    const accepts: CreatorVerifier<string> = async (challenge, evidence) => {
      seen.push(challenge);
      return evidence === "signed" && bytesEqual(challenge, expected);
    };
    expect(await verifyCreator(accepts, "signed", label, versionHash, bound)).toBe(true);
    expect(await verifyCreator(accepts, "forged", label, versionHash, bound)).toBe(false);
    // Another bound value is another challenge, which the creator did not sign.
    expect(await verifyCreator(accepts, "signed", label, versionHash, new Uint8Array(32))).toBe(false);
    expect(seen[0]).toEqual(expected);
  });

  it("refuses any answer but true, and passes on a verifier that could not run", async () => {
    const cannotRun: CreatorVerifier<null> = async () => {
      throw new Error("worker did not start");
    };
    await expect(verifyCreator(cannotRun, null, label, versionHash)).rejects.toThrow("worker did not start");
    const loose = (async () => "yes") as unknown as CreatorVerifier<null>;
    expect(await verifyCreator(loose, null, label, versionHash)).toBe(false);
  });
});
