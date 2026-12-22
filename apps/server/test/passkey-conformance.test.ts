// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The browser, monitor and archive checks agree with the server library for every registered key. */
import { describe, expect, it } from "vitest";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import {
  PASSKEY_ALGORITHMS,
  fromBase64Url,
  toBase64Url,
  verifyRecordedAssertion,
  type CborValue,
} from "@petitions/crypto";
import { encodeCbor } from "@petitions/test-helpers/cbor";
import {
  TEST_PASSKEY_ALGORITHMS,
  testAssertion,
  testPasskey,
  testRegistration,
  toDer,
} from "@petitions/test-helpers/passkeys";
import { verifyRegistration } from "../src/security/webauthn.ts";

const origin = "https://peticoes.example";
const rpId = "peticoes.example";
const challenge = new Uint8Array(32).fill(7);

type Evidence = Awaited<ReturnType<typeof testAssertion>>;

async function verdicts(evidence: Evidence, coseKey: Uint8Array) {
  const ours = await verifyRecordedAssertion(evidence, { challenge, coseCredentialPublicKey: coseKey });
  const library = await verifyAuthenticationResponse({
    response: {
      id: "credential",
      rawId: "credential",
      type: "public-key",
      response: evidence,
      clientExtensionResults: {},
    },
    expectedChallenge: toBase64Url(challenge),
    expectedOrigin: origin,
    expectedRPID: rpId,
    requireUserVerification: true,
    credential: { id: "credential", publicKey: coseKey as Uint8Array<ArrayBuffer>, counter: 0 },
  }).then(
    (verification) => verification.verified,
    () => false,
  );
  return { ours, library };
}

/** Whether the server registers a passkey with this key. */
const registers = async (coseKey: Uint8Array) =>
  (
    await verifyRegistration(
      { name: "Test", id: rpId, origin },
      await testRegistration(coseKey, challenge, origin),
      challenge,
    )
  ).ok;

const withEntry = (entries: [number, CborValue][], label: number, value: CborValue) =>
  encodeCbor(new Map([...entries, [label, value]]));

/** The site checks that the key type and curve match the algorithm. The library accepts some mismatched labels. */
const libraryAcceptsRelabelled = (algorithm: string, id: number) =>
  algorithm === "EdDSA" || (algorithm === "ES256" && id === -257);

describe.each(TEST_PASSKEY_ALGORITHMS)("%s: our verifier and the server's library", (algorithm) => {
  it("agree on a genuine assertion, another key's, changed authenticator data, an unknown algorithm and a damaged key", async () => {
    const passkey = await testPasskey(algorithm);
    const evidence = await testAssertion(passkey, challenge, origin);
    expect(await verdicts(evidence, passkey.coseKey)).toEqual({ ours: true, library: true });
    expect(await registers(passkey.coseKey)).toBe(true);
    expect(await verdicts(evidence, (await testPasskey(algorithm)).coseKey)).toEqual({ ours: false, library: false });

    const authenticatorData = fromBase64Url(evidence.authenticatorData);
    authenticatorData[36]! ^= 1;
    const changed = { ...evidence, authenticatorData: toBase64Url(authenticatorData) };
    expect(await verdicts(changed, passkey.coseKey)).toEqual({ ours: false, library: false });

    const unknown = withEntry(passkey.entries, 3, -999);
    expect(await verdicts(evidence, unknown)).toEqual({ ours: false, library: false });
    expect(await registers(unknown)).toBe(false);

    const [label, bytes] = passkey.entries.find(([, value]) => value instanceof Uint8Array)!;
    const truncated = withEntry(passkey.entries, label, (bytes as Uint8Array).subarray(2));
    expect(await verdicts(evidence, truncated)).toEqual({ ours: false, library: false });
    expect(await registers(truncated)).toBe(false);
  });

  it("refuse the key labelled as each other algorithm the site asks for, but where ours is stricter; none registers", async () => {
    const passkey = await testPasskey(algorithm);
    const evidence = await testAssertion(passkey, challenge, origin);
    const [, own] = passkey.entries[0]!;
    for (const { id } of PASSKEY_ALGORITHMS.filter((other) => other.id !== own)) {
      const relabelled = withEntry(passkey.entries, 3, id);
      expect(await verdicts(evidence, relabelled)).toEqual({
        ours: false,
        library: libraryAcceptsRelabelled(algorithm, id),
      });
      expect(await registers(relabelled)).toBe(false);
    }
  });
});

describe("where our verifier is stricter than the server's library, by design, and the server registers no such key", () => {
  it("refuses a P-384 key labelled ES256", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const coseKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 2],
        [3, -7],
        [-1, 2],
        [-2, raw.slice(1, 49)],
        [-3, raw.slice(49)],
      ]),
    );
    const sign = async (data: Uint8Array) =>
      toDer(
        new Uint8Array(
          await crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            pair.privateKey,
            data as Uint8Array<ArrayBuffer>,
          ),
        ),
      );
    const evidence = await testAssertion({ sign }, challenge, origin);
    expect(await verdicts(evidence, coseKey)).toEqual({ ours: false, library: true });
    expect(await registers(coseKey)).toBe(false);
  });

  it("refuses an RSA key shorter than 2048 bits", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 1024, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const coseKey = encodeCbor(
      new Map<number, CborValue>([
        [1, 3],
        [3, -257],
        [-1, fromBase64Url(jwk.n!)],
        [-2, fromBase64Url(jwk.e!)],
      ]),
    );
    const sign = async (data: Uint8Array) =>
      new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, data as Uint8Array<ArrayBuffer>));
    const evidence = await testAssertion({ sign }, challenge, origin);
    expect(await verdicts(evidence, coseKey)).toEqual({ ours: false, library: true });
    expect(await registers(coseKey)).toBe(false);
  });
});
