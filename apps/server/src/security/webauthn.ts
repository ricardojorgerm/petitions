// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Passkeys via @simplewebauthn/server. Every assertion requires user verification and an action-bound challenge
 * the caller recomputes; registration uses a single-use server nonce. Passkeys identify and sign only: their
 * public keys are never used for encryption.
 */
import {
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  PASSKEY_ALGORITHMS,
  concatBytes,
  fromBase64Url,
  isObject,
  passkeySignatureCheck,
  sha256,
  toBase64Url,
} from "@petitions/crypto";
import {
  ASSERTION_FIELD_MAX,
  CREDENTIAL_FIELD_MAX,
  CREDENTIAL_PUBLIC_KEY_MAX,
  err,
  ok,
  type AssertionVerifier,
  type Result,
  type Storage,
} from "@petitions/core";

const PASSKEY_ALGORITHM_IDS = PASSKEY_ALGORITHMS.map((algorithm) => algorithm.id);

export interface RelyingParty {
  name: string;
  id: string;
  origin: string;
}

/** A field kept as evidence of the assertion, within its limit. */
const evidenceText = (value: unknown) => typeof value === "string" && value.length <= ASSERTION_FIELD_MAX;
// A browser may leave an optional field out or send it as null.
const optionalText = (value: unknown) => value === undefined || value === null || typeof value === "string";

/** Whether a browser's answer has every field of an authentication response, with the type each must have. */
function isAuthenticationResponse(value: unknown): value is AuthenticationResponseJSON {
  if (!isObject(value) || !isObject(value["response"])) return false;
  const inner = value["response"];
  return (
    typeof value["id"] === "string" &&
    typeof value["rawId"] === "string" &&
    value["type"] === "public-key" &&
    isObject(value["clientExtensionResults"]) &&
    optionalText(value["authenticatorAttachment"]) &&
    evidenceText(inner["authenticatorData"]) &&
    evidenceText(inner["clientDataJSON"]) &&
    evidenceText(inner["signature"]) &&
    optionalText(inner["userHandle"])
  );
}

export function createAssertionVerifier(storage: Storage, relyingParty: RelyingParty): AssertionVerifier {
  return {
    async verifyAssertion(response, expectedChallenge) {
      if (!isAuthenticationResponse(response)) return err("assertion-invalid");
      const credential = await storage.getCredential(response.id);
      if (!credential) return err("assertion-invalid");
      // Only what the assertion itself can get wrong is refused as invalid; a storage failure is a server error.
      let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
      let assertionDataDigest: Uint8Array;
      try {
        verification = await verifyAuthenticationResponse({
          response,
          expectedChallenge: toBase64Url(expectedChallenge),
          expectedOrigin: relyingParty.origin,
          expectedRPID: relyingParty.id,
          requireUserVerification: true,
          credential: {
            id: credential.id,
            publicKey: credential.publicKey as Uint8Array<ArrayBuffer>,
            // The library has no way to skip its own counter check; the stored value is judged below.
            counter: 0,
          },
        });
        assertionDataDigest = await sha256(
          concatBytes(
            fromBase64Url(response.response.authenticatorData),
            fromBase64Url(response.response.clientDataJSON),
          ),
        );
      } catch {
        return err("assertion-invalid");
      }
      if (!verification.verified) return err("assertion-invalid");
      // The counter is judged by the storage (copied authenticators, exact retries).
      if (
        !(await storage.acceptCredentialCounter(
          credential.id,
          verification.authenticationInfo.newCounter,
          assertionDataDigest,
        ))
      )
        return err("assertion-invalid");
      return ok({
        accountId: credential.accountId,
        credentialId: credential.id,
        credentialPublicKey: credential.publicKey,
        evidence: {
          authenticatorData: response.response.authenticatorData,
          clientDataJSON: response.response.clientDataJSON,
          signature: response.response.signature,
          credentialId: credential.id,
        },
      });
    },
  };
}

/**
 * Registration options. The user handle is the account's own (stable across its
 * passkeys), so passkey managers show one account and the authenticator refuses
 * a second passkey for it; existing passkeys are excluded for the same reason.
 */
export async function registrationOptions(
  relyingParty: RelyingParty,
  challenge: Uint8Array,
  userLabel: string,
  userHandle: Uint8Array,
  excludeCredentialIds: readonly string[],
) {
  return generateRegistrationOptions({
    rpName: relyingParty.name,
    rpID: relyingParty.id,
    userName: userLabel,
    userDisplayName: userLabel,
    userID: userHandle as Uint8Array<ArrayBuffer>,
    challenge: challenge as Uint8Array<ArrayBuffer>,
    attestationType: "none",
    excludeCredentials: excludeCredentialIds.map((id) => ({ id })),
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
    supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    timeout: 120_000,
  });
}

/** Every transport WebAuthn defines, in the order a browser lists them. */
const TRANSPORTS = ["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"];

interface RegisteredCredential {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
}

export async function verifyRegistration(
  relyingParty: RelyingParty,
  response: unknown,
  challenge: Uint8Array,
): Promise<Result<RegisteredCredential, "registration-invalid">> {
  try {
    const verification = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge: toBase64Url(challenge),
      expectedOrigin: relyingParty.origin,
      expectedRPID: relyingParty.id,
      requireUserVerification: true,
      // A passkey of an algorithm the options did not ask for is refused.
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    });
    if (!verification.verified || !verification.registrationInfo) return err("registration-invalid");
    const credential = verification.registrationInfo.credential;
    // A key some checker of an author's passkey would refuse: the server keeps none.
    if (!passkeySignatureCheck(credential.publicKey)) return err("registration-invalid");
    // A longer id or key could never be named as a petition's author, nor hold a wrap of the keyring.
    if (
      credential.id.length > CREDENTIAL_FIELD_MAX ||
      toBase64Url(credential.publicKey).length > CREDENTIAL_PUBLIC_KEY_MAX
    )
      return err("registration-invalid");
    // No signature covers the transports, and the library passes on whatever the browser sent in their place.
    const reported: unknown = credential.transports;
    return ok({
      credentialId: credential.id,
      publicKey: new Uint8Array(credential.publicKey),
      counter: credential.counter,
      transports: Array.isArray(reported) ? TRANSPORTS.filter((transport) => reported.includes(transport)) : [],
    });
  } catch {
    return err("registration-invalid");
  }
}
