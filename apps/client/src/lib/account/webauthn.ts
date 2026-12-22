// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Passkeys in the browser via @simplewebauthn/browser, with the WebAuthn PRF extension evaluated at the fixed salt
 * H(L(prf)). The PRF output stays in the browser: it is removed from the response before anything is sent to the site.
 */
import {
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import { prfSalt, toBase64Url } from "@petitions/crypto";
import { ceremony } from "./ceremony.ts";

interface PrfResults {
  enabled?: boolean;
  results?: { first?: BufferSource };
}

/** The PRF output in `response` and whether the passkey supports PRF. Deletes it from `response`, so none is sent. */
export function takePrf(response: { clientExtensionResults: Record<string, unknown> }): {
  output: Uint8Array | undefined;
  enabled: boolean;
} {
  const prf = response.clientExtensionResults["prf"] as PrfResults | undefined;
  const first = prf?.results?.first;
  const output = first
    ? first instanceof ArrayBuffer
      ? new Uint8Array(first.slice(0))
      : new Uint8Array(first.buffer, first.byteOffset, first.byteLength).slice()
    : undefined;
  delete response.clientExtensionResults["prf"];
  return { output, enabled: Boolean(prf?.enabled || output) };
}

export interface CreatedPasskey {
  response: RegistrationResponseJSON;
  prfOutput: Uint8Array | undefined;
  prfEnabled: boolean;
}

export async function createPasskey(optionsJSON: PublicKeyCredentialCreationOptionsJSON): Promise<CreatedPasskey> {
  const salt = await prfSalt();
  const options = {
    ...optionsJSON,
    extensions: { ...optionsJSON.extensions, prf: { eval: { first: salt } } },
  };
  const response = await ceremony(() =>
    startRegistration({
      optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
    }),
  );
  const prf = takePrf(response as unknown as { clientExtensionResults: Record<string, unknown> });
  return { response, prfOutput: prf.output, prfEnabled: prf.enabled };
}

export interface Assertion {
  response: AuthenticationResponseJSON;
  prfOutput: Uint8Array | undefined;
}

/**
 * One OS passkey prompt, bound to `challenge` (an action-bound labelled hash). The PRF output opens the
 * account, so it is asked for only with `prf` (signing in, unlocking); every other prompt never has it.
 */
export async function getAssertion(
  challenge: Uint8Array,
  rpId: string,
  allowCredentialIds: readonly string[] = [],
  { prf: withPrf = false }: { prf?: boolean } = {},
): Promise<Assertion> {
  const optionsJSON = {
    challenge: toBase64Url(challenge),
    rpId,
    userVerification: "required",
    timeout: 120_000,
    allowCredentials: allowCredentialIds.map((id) => ({
      id,
      type: "public-key",
    })),
    ...(withPrf ? { extensions: { prf: { eval: { first: await prfSalt() } } } } : {}),
  };
  const response = await ceremony(() =>
    startAuthentication({
      optionsJSON: optionsJSON as never,
    }),
  );
  // Taken out of the response whatever was asked, so nothing of it is sent; kept only when asked for.
  const prf = takePrf(response as unknown as { clientExtensionResults: Record<string, unknown> });
  if (!withPrf) prf.output?.fill(0);
  return { response, prfOutput: withPrf ? prf.output : undefined };
}

interface SignalApi {
  signalCurrentUserDetails?(details: {
    rpId: string;
    userId: string;
    name: string;
    displayName: string;
  }): Promise<void>;
  signalAllAcceptedCredentials?(details: {
    rpId: string;
    userId: string;
    allAcceptedCredentialIds: string[];
  }): Promise<void>;
}
/**
 * Keeps the system's passkey list in step with the account (WebAuthn signals, where the browser has them):
 * the account's public name instead of the generic label, and passkeys removed here disappear there too.
 * Nothing is sent to the site and nothing is asked of the person; browsers without the signals ignore it.
 */
export async function signalAccount(
  rpId: string,
  userId: string,
  name: string | undefined,
  acceptedCredentialIds: string[],
): Promise<void> {
  const api = (globalThis.PublicKeyCredential ?? {}) as unknown as SignalApi;
  if (name)
    await api.signalCurrentUserDetails
      ?.call(globalThis.PublicKeyCredential, { rpId, userId, name, displayName: name })
      .catch(() => undefined);
  if (acceptedCredentialIds.length)
    await api.signalAllAcceptedCredentials
      ?.call(globalThis.PublicKeyCredential, { rpId, userId, allAcceptedCredentialIds: acceptedCredentialIds })
      .catch(() => undefined);
}
