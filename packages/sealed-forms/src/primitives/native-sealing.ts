// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Each native primitive is probed once. Portable code handles unavailable X-Wing or ChaCha20-Poly1305 operations. */
import { AeadId, KemId, type AeadInterface, type CipherSuite, type KemInterface } from "@hpke/core";
import { XWing } from "@hpke/hybridkem-x-wing";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { engineHas } from "./engine.ts";
import { hpkeCipher, sealWith, X_WING } from "./hpke.ts";

/** WebCrypto as the engines that have these algorithms define it: the standard library's types predate them. */
interface EngineCrypto {
  importKey(
    format: string,
    key: ArrayBufferLike | ArrayBufferView,
    algorithm: string,
    extractable: false,
    usages: string[],
  ): Promise<CryptoKey>;
  generateKey(algorithm: string, extractable: false, usages: string[]): Promise<CryptoKey & CryptoKeyPair>;
  encapsulateBits(algorithm: string, key: CryptoKey): Promise<{ sharedKey: ArrayBuffer; ciphertext: ArrayBuffer }>;
  encrypt(algorithm: AeadParams, key: CryptoKey, data: ArrayBuffer): Promise<ArrayBuffer>;
  decrypt(algorithm: AeadParams, key: CryptoKey, data: ArrayBuffer): Promise<ArrayBuffer>;
}
type AeadParams = { name: string; iv: ArrayBuffer; additionalData?: ArrayBuffer };

const engine = () => crypto.subtle as unknown as EngineCrypto;
const X_WING_NATIVE = "MLKEM768-X25519";
const CHACHA_NATIVE = "ChaCha20-Poly1305";

/** Only what sealing calls: reading the recipient's key and encapsulating to it. */
const nativeXWing = {
  id: KemId.XWing,
  secretSize: 32,
  encSize: X_WING.encapsulatedKeyBytes,
  publicKeySize: X_WING.publicKeyBytes,
  privateKeySize: 32,
  deserializePublicKey: (key: ArrayBuffer) =>
    engine().importKey("raw-public", key, X_WING_NATIVE, false, ["encapsulateBits"]),
  async encap({ recipientPublicKey }: { recipientPublicKey: CryptoKey }) {
    const { sharedKey, ciphertext } = await engine().encapsulateBits(X_WING_NATIVE, recipientPublicKey);
    return { sharedSecret: sharedKey, enc: ciphertext };
  },
} as unknown as KemInterface;

const nativeChacha: AeadInterface = {
  id: AeadId.Chacha20Poly1305,
  keySize: 32,
  nonceSize: 12,
  tagSize: 16,
  createEncryptionContext(rawKey) {
    const key = engine().importKey("raw-secret", rawKey, CHACHA_NATIVE, false, ["encrypt", "decrypt"]);
    const run = (operation: "encrypt" | "decrypt") => async (iv: ArrayBuffer, data: ArrayBuffer, aad: ArrayBuffer) =>
      engine()[operation]({ name: CHACHA_NATIVE, iv, additionalData: aad }, await key, data);
    return { seal: run("encrypt"), open: run("decrypt") };
  },
};

async function nativeSealingSuite(): Promise<CipherSuite> {
  const [kem, aead] = await Promise.all([
    engineHas(X_WING_NATIVE, async () => {
      const pair = await engine().generateKey(X_WING_NATIVE, false, ["encapsulateBits", "decapsulateBits"]);
      await engine().encapsulateBits(X_WING_NATIVE, pair.publicKey);
    }),
    engineHas(CHACHA_NATIVE, async () => {
      const key = await engine().generateKey(CHACHA_NATIVE, false, ["encrypt"]);
      await engine().encrypt({ name: CHACHA_NATIVE, iv: new ArrayBuffer(12) }, key, new ArrayBuffer(1));
    }),
  ]);
  return hpkeCipher(kem ? nativeXWing : new XWing(), aead ? nativeChacha : new Chacha20Poly1305());
}

let sealing: Promise<CipherSuite> | undefined;

export async function sealBytes(
  publicKey: Uint8Array,
  plaintext: Uint8Array,
  infoLabel: string,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  return sealWith(await (sealing ??= nativeSealingSuite()), publicKey, plaintext, infoLabel, aad);
}
