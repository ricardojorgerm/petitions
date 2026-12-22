// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * HPKE base mode (RFC 9180) with HKDF-SHA256 and ChaCha20-Poly1305 via hpke-js: the suite registry and sealing, to
 * X-Wing keys only. Opening and the key pair are in `open/hpke.ts`, the key holder's entry, which alone carries the
 * X25519 KEM. Every key and record begins with its suite's descriptor (a format version byte and a suite byte), which
 * sealing also puts before the `info` label, so it cannot be altered or stripped. Wire format: descriptor ‖ enc ‖ ct.
 */
import { CipherSuite, HkdfSha256, type AeadInterface, type KemInterface } from "@hpke/core";
import { XWing } from "@hpke/hybridkem-x-wing";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { concatBytes, copyIntoFreshBuffer, utf8 } from "./encoding.ts";

export interface HpkeSuite {
  readonly descriptor: Uint8Array;
  readonly publicKeyBytes: number;
  readonly privateKeyBytes: number;
  readonly encapsulatedKeyBytes: number;
}

/** ChaCha20-Poly1305's tag, after every suite's ciphertext. */
const TAG_BYTES = 16;

/** X-Wing combines X25519 and ML-KEM-768 (draft-connolly-cfrg-xwing-kem), format version 1, suite 1. */
export const X_WING_DESCRIPTOR = /* @__PURE__ */ Uint8Array.of(1, 1);
export const X_WING: HpkeSuite = {
  descriptor: X_WING_DESCRIPTOR,
  publicKeyBytes: 1216,
  privateKeyBytes: 32,
  encapsulatedKeyBytes: 1120,
};

/** Keys and records without a descriptor use DHKEM(X25519, HKDF-SHA256) for opening only. */
export const X25519: HpkeSuite = {
  descriptor: /* @__PURE__ */ new Uint8Array(),
  publicKeyBytes: 32,
  privateKeyBytes: 32,
  encapsulatedKeyBytes: 32,
};

/** X25519 comes last because its empty descriptor matches every prefix. */
const SUITES = [X_WING, X25519];

/** The length of what sealing `plaintextBytes` bytes to a key of `suite` makes. */
export const hpkeSealedLength = (suite: HpkeSuite, plaintextBytes: number): number =>
  suite.descriptor.length + suite.encapsulatedKeyBytes + plaintextBytes + TAG_BYTES;

/** Whether `bytes` begin with `descriptor`, which is public: no constant-time comparison. */
export const beginsWith = (bytes: Uint8Array, descriptor: Uint8Array): boolean =>
  descriptor.every((byte, index) => bytes[index] === byte);

/**
 * Returns the first suite matching both prefix and length, with its remaining bytes, or `undefined` for no match.
 * A bare 32-byte key always selects X25519, regardless of its prefix.
 */
export function readDescriptor(
  bytes: Uint8Array,
  fits: (suite: HpkeSuite, length: number) => boolean,
): { suite: HpkeSuite; body: Uint8Array } | undefined {
  const suite = SUITES.find(
    (candidate) =>
      beginsWith(bytes, candidate.descriptor) && fits(candidate, bytes.length - candidate.descriptor.length),
  );
  return suite && { suite, body: bytes.subarray(suite.descriptor.length) };
}

/** Whether `publicKey` is a key of one of the suites: the check a form's key passes before anyone seals to it. */
export const isPublicKey = (publicKey: Uint8Array): boolean =>
  readDescriptor(publicKey, (suite, length) => length === suite.publicKeyBytes) !== undefined;

/** A cipher suite of `kem`, HKDF-SHA256 and ChaCha20-Poly1305. */
export const hpkeCipher = (kem: KemInterface, aead: AeadInterface = new Chacha20Poly1305()): CipherSuite =>
  new CipherSuite({ kem, kdf: new HkdfSha256(), aead });

let xWingCipher: CipherSuite | undefined;
/** The portable X-Wing cipher suite: every X-Wing open, and every seal outside Node. */
export const xWingHpkeSuite = (): CipherSuite => (xWingCipher ??= hpkeCipher(new XWing()));

/** X-Wing's public key for its 32-byte seed. */
export async function xWingPublicKey(privateKey: Uint8Array): Promise<Uint8Array> {
  const kem = new XWing();
  const pair = await kem.generateKeyPairDerand(copyIntoFreshBuffer(privateKey));
  return new Uint8Array(await kem.serializePublicKey(pair.publicKey));
}

/** Seals to an X-Wing key with `cipher`: the portable one below, or the engine's own (`native-sealing.ts`). */
export async function sealWith(
  cipher: CipherSuite,
  recipientPublicKey: Uint8Array,
  plaintext: Uint8Array,
  infoLabel: string,
  aad: Uint8Array = new Uint8Array(),
): Promise<Uint8Array> {
  if (!beginsWith(recipientPublicKey, X_WING_DESCRIPTOR)) throw new RangeError("not a sealing key");
  // Only to X-Wing keys: its KEM refuses any other length.
  const kemKey = recipientPublicKey.subarray(X_WING_DESCRIPTOR.length);
  const publicKey = await cipher.kem.deserializePublicKey(copyIntoFreshBuffer(kemKey).buffer);
  const { ct, enc } = await cipher.seal(
    { recipientPublicKey: publicKey, info: concatBytes(X_WING_DESCRIPTOR, utf8(infoLabel)) },
    copyIntoFreshBuffer(plaintext).buffer,
    copyIntoFreshBuffer(aad).buffer,
  );
  return concatBytes(X_WING_DESCRIPTOR, new Uint8Array(enc), new Uint8Array(ct));
}

/** Sealing with the portable cipher, where `#sealing` resolves outside Node (package.json). */
export const sealBytes = (
  publicKey: Uint8Array,
  plaintext: Uint8Array,
  infoLabel: string,
  aad?: Uint8Array,
): Promise<Uint8Array> => sealWith(xWingHpkeSuite(), publicKey, plaintext, infoLabel, aad);
