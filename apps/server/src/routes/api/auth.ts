// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Passkey registration and sign-in, and recovery-code sign-in. Challenges are single-use; PRF output never arrives. */
import { Hono, type Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { loginChallenge, toBase64Url, toHex, verifyRecoveryChallenge } from "@petitions/crypto";
import {
  administratorSetupExpired,
  challengePurpose,
  consumeChallenge,
  expiryAfter,
  issueChallenge,
  newUserHandle,
  openRegistration,
  registerPasskey,
  registrantFor,
  type SessionVerifier,
} from "@petitions/core";
import type { ServerDependencies } from "../../dependencies.ts";
import { bytes, errorResponse, readJson, type AppEnvironment } from "../../http.ts";
import { SESSION_COOKIE, SESSION_COOKIE_PATH } from "../../security/session.ts";
import { registrationOptions, verifyRegistration } from "../../security/webauthn.ts";

/**
 * Sets the session cookie. The answer goes into the response body: the browser cannot read the cookie, and
 * its pages show that a session is open (and offer to end it) from this time alone, asking the site nothing.
 */
export function startSession(
  c: Context,
  dependencies: ServerDependencies,
  accountId: string,
  verifiedWith: SessionVerifier,
  /** When the user was verified: now, unless the session replaces one that keeps its earlier time. */
  userVerifiedAt?: Date,
): { sessionExpiresAt: string } {
  const now = dependencies.context.clock.now();
  const expiresAt = expiryAfter(dependencies.context, dependencies.config.windows.sessionHours * 60);
  const value = dependencies.sessions.encode({
    accountId,
    userVerifiedAt: userVerifiedAt ?? now,
    expiresAt,
    verifiedWith,
  });
  setCookie(c, SESSION_COOKIE, value, {
    httpOnly: true,
    secure: dependencies.config.site.origin.startsWith("https://"),
    sameSite: "Strict",
    path: SESSION_COOKIE_PATH,
    maxAge: Math.floor((expiresAt.getTime() - now.getTime()) / 1000),
  });
  return { sessionExpiresAt: expiresAt.toISOString() };
}

/** What the browser needs to unlock the account after an assertion with this credential. */
export async function keyringSnapshot(dependencies: ServerDependencies, accountId: string, credentialId: string) {
  const keyring = await dependencies.context.storage.getKeyring(accountId);
  const credential = await dependencies.context.storage.getCredential(credentialId);
  return {
    accountId,
    credentialId,
    credentialPublicKey: credential ? toBase64Url(credential.publicKey) : null,
    encryptedKeyring: keyring ? toBase64Url(keyring.encryptedKeyring) : null,
    wrap: keyring?.passkeyWraps[credentialId] ?? null,
    revision: keyring?.revision ?? 0,
  };
}

/** The name passkey managers show: neutral, and the same for every passkey of one account. */
const passkeyLabel = (siteName: string, userHandle: Uint8Array) => `${siteName} · ${toHex(userHandle).slice(0, 6)}`;

const intentSchema = z.object({ intent: z.enum(["new", "add"]) });
const registerSchema = z.object({
  intent: z.enum(["new", "add"]),
  nonce: bytes,
  response: z.unknown(),
  prfEnabled: z.boolean(),
});
const nonceSchema = z.object({ purpose: z.literal("login") });
const loginSchema = z.object({ nonce: bytes, response: z.unknown() });
const recoverySchema = z.object({
  nonce: bytes,
  publicKey: bytes,
  signature: bytes,
});

export function authRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;

  app.post("/register/options", async (c) => {
    const body = await readJson(c, intentSchema);
    if (!body) return errorResponse(c, "registration-invalid");
    const siteName = c.get("t").t("site.name");
    const registering = registrantFor(context, body.intent, c.get("session"));
    if (!registering.ok) return errorResponse(c, registering.error);
    const target = await openRegistration(context, registering.value);
    if (!target.ok) return errorResponse(c, target.error);
    if (target.value.kind === "new") {
      // Whatever session this browser holds is ignored: this is a separate account.
      const nonce = await issueChallenge(context, challengePurpose.registerNew);
      const userHandle = await newUserHandle(nonce);
      return c.json({
        nonce: toBase64Url(nonce),
        options: await registrationOptions(
          dependencies.relyingParty,
          nonce,
          passkeyLabel(siteName, userHandle),
          userHandle,
          [],
        ),
      });
    }
    const { account, credentialIds } = target.value;
    const nonce = await issueChallenge(context, challengePurpose.registerAdd(account.id));
    return c.json({
      nonce: toBase64Url(nonce),
      options: await registrationOptions(
        dependencies.relyingParty,
        nonce,
        passkeyLabel(siteName, account.userHandle),
        account.userHandle,
        credentialIds,
      ),
    });
  });

  app.post("/register", async (c) => {
    const body = await readJson(c, registerSchema);
    if (!body) return errorResponse(c, "registration-invalid");
    const registering = registrantFor(context, body.intent, c.get("session"));
    if (!registering.ok) return errorResponse(c, registering.error);
    const registrant = registering.value;
    const purpose =
      registrant.kind === "add"
        ? challengePurpose.registerAdd(registrant.session.accountId)
        : challengePurpose.registerNew;
    if (!(await consumeChallenge(context, body.nonce, purpose))) return errorResponse(c, "challenge-invalid");
    const verified = await verifyRegistration(dependencies.relyingParty, body.response, body.nonce);
    if (!verified.ok) return errorResponse(c, verified.error);
    const { credentialId, publicKey, counter, transports } = verified.value;
    const registered = await registerPasskey(
      context,
      registrant,
      { id: credentialId, publicKey, counter, transports, prfCapable: body.prfEnabled },
      body.nonce,
    );
    if (!registered.ok) return errorResponse(c, registered.error);
    const { accountId } = registered.value;
    // A new account replaces any earlier session; an added passkey keeps the session it was added from.
    const started =
      registrant.kind === "add" ? {} : startSession(c, dependencies, accountId, { kind: "passkey", credentialId });
    return c.json({
      ...(await keyringSnapshot(dependencies, accountId, credentialId)),
      ...started,
      isNew: registrant.kind === "new",
    });
  });

  app.post("/nonce", async (c) => {
    const body = await readJson(c, nonceSchema);
    if (!body) return errorResponse(c, "challenge-invalid");
    const nonce = await issueChallenge(context, challengePurpose.login);
    return c.json({ nonce: toBase64Url(nonce) });
  });

  app.post("/login", async (c) => {
    const body = await readJson(c, loginSchema);
    if (!body) return errorResponse(c, "assertion-invalid");
    // The challenge is used up first: verifying advances the passkey's counter, which a replay over a used
    // challenge must not do.
    if (!(await consumeChallenge(context, body.nonce, challengePurpose.login)))
      return errorResponse(c, "challenge-invalid");
    const verified = await context.assertions.verifyAssertion(body.response, await loginChallenge(body.nonce));
    if (!verified.ok) return errorResponse(c, verified.error);
    const started = startSession(c, dependencies, verified.value.accountId, {
      kind: "passkey",
      credentialId: verified.value.credentialId,
    });
    return c.json({
      ...(await keyringSnapshot(dependencies, verified.value.accountId, verified.value.credentialId)),
      ...started,
    });
  });

  app.post("/logout", (c) => {
    endSession(c);
    return c.json({ ok: true });
  });

  app.post("/recovery/nonce", async (c) =>
    c.json({ nonce: toBase64Url(await issueChallenge(context, challengePurpose.recovery)) }),
  );

  app.post("/recovery", async (c) => {
    const body = await readJson(c, recoverySchema);
    if (!body) return errorResponse(c, "recovery-invalid");
    // The challenge is used up first, as for a passkey, so each guess at a code needs a new one. Every refusal
    // gets the same answer: a caller learns nothing about which part was wrong.
    if (!(await consumeChallenge(context, body.nonce, challengePurpose.recovery)))
      return errorResponse(c, "recovery-invalid");
    const keyring = await context.storage.findKeyringByRecoveryKey(body.publicKey);
    if (!keyring || !(await verifyRecoveryChallenge(body.publicKey, body.nonce, body.signature))) {
      return errorResponse(c, "recovery-invalid");
    }
    // The administrator's printed code works for a day if unused.
    if (await administratorSetupExpired(context, keyring.accountId)) return errorResponse(c, "recovery-invalid");
    const started = startSession(c, dependencies, keyring.accountId, {
      kind: "recovery",
      recoveryPublicKey: toBase64Url(body.publicKey),
    });
    return c.json({
      ...started,
      accountId: keyring.accountId,
      encryptedKeyring: toBase64Url(keyring.encryptedKeyring),
      recoveryWrap: keyring.recovery.wrap,
    });
  });

  return app;
}

/** Signs out by clearing the API session cookie. */
export function endSession(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: SESSION_COOKIE_PATH });
}
