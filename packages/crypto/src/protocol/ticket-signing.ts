// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Server-only blind ticket signing uses Node's native RSA implementation (RFC 9474 §4.2). */
import { constants, createPrivateKey, privateDecrypt } from "node:crypto";

/** The blind signature on `blinded`; throws unless it is exactly as long as the key's modulus. */
export async function blindSignTicket(privateKeyPkcs8: Uint8Array, blinded: Uint8Array): Promise<Uint8Array> {
  const key = createPrivateKey({
    // A view, not a copy: the caller wipes its key bytes.
    key: Buffer.from(privateKeyPkcs8.buffer, privateKeyPkcs8.byteOffset, privateKeyPkcs8.byteLength),
    format: "der",
    type: "pkcs8",
  });
  const modulusBits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  // A shorter value would be signed as a smaller number without complaint.
  if (blinded.length !== modulusBits / 8) throw new RangeError("blinded value must be as long as the modulus");
  // Raw RSA, m^d mod n; OpenSSL refuses a value not below the modulus and checks its own CRT result.
  return new Uint8Array(privateDecrypt({ key, padding: constants.RSA_NO_PADDING }, blinded));
}
