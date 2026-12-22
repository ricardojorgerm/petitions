// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Opening HPKE messages and making the key pair they open with. A private key is its suite's descriptor and the KEM's
 * 32-byte key, and opens only records that begin with the same descriptor.
 */
import { DhkemX25519HkdfSha256 as NativeX25519, type CipherSuite } from "@hpke/core";
import { x25519 } from "@hpke/common";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import { bytesEqual, concatBytes, copyIntoFreshBuffer, utf8 } from "../primitives/encoding.ts";
import { engineHas } from "../primitives/engine.ts";
import {
  beginsWith,
  hpkeCipher,
  readDescriptor,
  X_WING,
  X_WING_DESCRIPTOR,
  xWingHpkeSuite,
  xWingPublicKey,
  type HpkeSuite,
} from "../primitives/hpke.ts";
import { asSecret, wipe, type Secret } from "../primitives/secret.ts";

type Opener = (sealed: Uint8Array, infoLabel: string, aad?: Uint8Array) => Promise<Uint8Array>;

let x25519Cipher: CipherSuite | undefined;
/** A suite's portable cipher suite: X25519's lives here, as only its records' holders need it. */
const portableCipher = (suite: HpkeSuite) =>
  suite === X_WING ? xWingHpkeSuite() : (x25519Cipher ??= hpkeCipher(new DhkemX25519HkdfSha256()));

/** The suite a private key names, and the KEM's key after the descriptor; undefined for a key of none. */
const readPrivateKey = (privateKey: Uint8Array) =>
  readDescriptor(privateKey, (suite, length) => length === suite.privateKeyBytes);

/** An X-Wing key pair: every new form's. */
export async function generateKeyPair(): Promise<{ publicKey: Uint8Array; privateKey: Secret<Uint8Array> }> {
  const kem = xWingHpkeSuite().kem;
  const keyPair = await kem.generateKeyPair();
  const seed = new Uint8Array(await kem.serializePrivateKey(keyPair.privateKey));
  return {
    publicKey: concatBytes(X_WING_DESCRIPTOR, new Uint8Array(await kem.serializePublicKey(keyPair.publicKey))),
    privateKey: asSecret(concatBytes(X_WING_DESCRIPTOR, seed)),
  };
}

/** Whether `privateKey` makes `publicKey`; false for a key of no suite. */
export async function keysMatch(privateKey: Uint8Array, publicKey: Uint8Array): Promise<boolean> {
  const key = readPrivateKey(privateKey);
  if (!key) return false;
  const derived = key.suite === X_WING ? await xWingPublicKey(key.body) : x25519.getPublicKey(key.body);
  return bytesEqual(concatBytes(key.suite.descriptor, derived), publicKey);
}

/** The last key imported, so a list of 100,000 rows imports its key once; its copy is wiped when another replaces it. */
let kept: { privateKey: Uint8Array; opener: Promise<Opener> } | undefined;

/**
 * Throws if the ciphertext does not authenticate under this key, label and aad; a RangeError for a key of no suite.
 * The key is copied before anything awaits, so a caller may wipe or reuse its buffer as soon as it has called.
 */
export async function openBytes(
  privateKey: Uint8Array,
  sealed: Uint8Array,
  infoLabel: string,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  if (!kept || !bytesEqual(kept.privateKey, privateKey)) {
    wipe(kept?.privateKey);
    const entry = { privateKey: copyIntoFreshBuffer(privateKey), opener: importOpener(privateKey) };
    kept = entry;
    // A failed import is not kept: the next call tries again.
    entry.opener.catch(() => {
      if (kept !== entry) return;
      wipe(entry.privateKey);
      kept = undefined;
    });
  }
  const open = await kept.opener;
  return open(sealed, infoLabel, aad);
}

async function importOpener(privateKey: Uint8Array): Promise<Opener> {
  const key = readPrivateKey(privateKey);
  if (!key) throw new RangeError("not a private key of any sealing suite");
  const { suite, body } = key;
  // One snapshot for both implementations, its own bytes only (the key may be a view into a larger buffer).
  const snapshot = copyIntoFreshBuffer(body);
  try {
    return (await nativeOpener(suite, snapshot)) ?? (await portableOpener(suite, snapshot));
  } finally {
    wipe(snapshot);
  }
}

/** WebCrypto's X25519, which every engine has but a few older ones; asked once, not per key. */
const hasNativeX25519 = () =>
  engineHas("X25519", async () => {
    const pair = (await crypto.subtle.generateKey("X25519", false, ["deriveBits"])) as CryptoKeyPair;
    await crypto.subtle.deriveBits({ name: "X25519", public: pair.publicKey }, pair.privateKey, 256);
  });

/** The WebCrypto X25519 opener, or `undefined` for another suite or an engine without X25519. WebCrypto keeps its own copy of the key. */
async function nativeOpener(suite: HpkeSuite, privateKeyBytes: Uint8Array<ArrayBuffer>): Promise<Opener | undefined> {
  if (suite === X_WING || !(await hasNativeX25519())) return undefined;
  const native = hpkeCipher(new NativeX25519());
  const privateKey = await native.kem.deserializePrivateKey(privateKeyBytes.buffer);
  const publicKey = await native.kem.deserializePublicKey(x25519.getPublicKey(privateKeyBytes));
  const recipient = { privateKey, publicKey };
  return (sealed, infoLabel, aad) => openWithSuite(suite, native, recipient, sealed, infoLabel, aad);
}

/** The JavaScript KEM's opener, with the key deserialized once. The key object holds the copy it is given. */
async function portableOpener(suite: HpkeSuite, privateKeyBytes: Uint8Array): Promise<Opener> {
  const cipher = portableCipher(suite);
  const privateKey = await cipher.kem.deserializePrivateKey(copyIntoFreshBuffer(privateKeyBytes).buffer);
  return (sealed, infoLabel, aad) => openWithSuite(suite, cipher, privateKey, sealed, infoLabel, aad);
}

async function openWithSuite(
  suite: HpkeSuite,
  cipher: CipherSuite,
  recipientKey: CryptoKey | CryptoKeyPair,
  sealed: Uint8Array,
  infoLabel: string,
  aad: Uint8Array = new Uint8Array(),
): Promise<Uint8Array> {
  const { descriptor, encapsulatedKeyBytes } = suite;
  if (!beginsWith(sealed, descriptor)) throw new Error("sealed under another suite");
  const body = sealed.subarray(descriptor.length);
  const plaintext = await cipher.open(
    {
      recipientKey,
      enc: copyIntoFreshBuffer(body.subarray(0, encapsulatedKeyBytes)).buffer,
      info: concatBytes(descriptor, utf8(infoLabel)),
    },
    copyIntoFreshBuffer(body.subarray(encapsulatedKeyBytes)).buffer,
    copyIntoFreshBuffer(aad).buffer,
  );
  return new Uint8Array(plaintext);
}
