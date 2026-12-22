// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Stateless signed session cookies: base64url(JSON) "." HMAC, nothing stored server-side. The cookie records the
 * account and when and how it was last verified (to the millisecond, for step-up). Only the account's own routes
 * read it (`readsSession`); signing, withdrawal and public reads never do.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { fromBase64Url, fromUtf8, isObject, toBase64Url, utf8 } from "@petitions/crypto";
import type { Session, SessionVerifier } from "@petitions/core";

export const SESSION_COOKIE = "s";

/**
 * The session cookie is sent only to the API (`Path=/api/`): no page navigation carries it, so loading a
 * page never identifies an account. Pages that need the account ask the API.
 */
export const SESSION_COOKIE_PATH = "/api/";

/**
 * The cookie's payload: the account, the times of verification and expiry (milliseconds), and the verifier: its kind
 * (`k`) and what names it of that kind (`w`: the credential id or the recovery public key).
 */
interface SessionPayload {
  a: string;
  v: number;
  e: number;
  k: SessionVerifier["kind"];
  w: string;
}

function isSessionPayload(value: unknown): value is SessionPayload {
  if (!isObject(value)) return false;
  const { a, v, e, k, w } = value as Record<string, unknown>;
  return (
    typeof a === "string" &&
    a !== "" &&
    Number.isSafeInteger(v) &&
    Number.isSafeInteger(e) &&
    (k === "passkey" || k === "recovery") &&
    typeof w === "string" &&
    w !== ""
  );
}

export function createSessionCodec(key: Uint8Array) {
  const sign = (body: string) => createHmac("sha256", key).update(body).digest();
  return {
    encode(session: Session): string {
      const body = toBase64Url(
        utf8(
          JSON.stringify({
            a: session.accountId,
            v: session.userVerifiedAt.getTime(),
            e: session.expiresAt.getTime(),
            k: session.verifiedWith.kind,
            w:
              session.verifiedWith.kind === "passkey"
                ? session.verifiedWith.credentialId
                : session.verifiedWith.recoveryPublicKey,
          } satisfies SessionPayload),
        ),
      );
      return `${body}.${toBase64Url(sign(body))}`;
    },
    decode(value: string | undefined, now: Date): Session | undefined {
      if (!value) return undefined;
      // Exactly a body and its signature: anything after them would be ignored, so it is refused.
      const parts = value.split(".");
      if (parts.length !== 2) return undefined;
      const [body, signature] = parts;
      if (!body || !signature) return undefined;
      try {
        const expected = sign(body);
        const given = Buffer.from(fromBase64Url(signature));
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
        const parsed: unknown = JSON.parse(fromUtf8(fromBase64Url(body)));
        // The signature says the site wrote it; each field is still checked to be what a session holds. A
        // cookie that does not name what verified the user is no session.
        if (!isSessionPayload(parsed)) return undefined;
        const session: Session = {
          accountId: parsed.a,
          userVerifiedAt: new Date(parsed.v),
          expiresAt: new Date(parsed.e),
          verifiedWith:
            parsed.k === "passkey"
              ? { kind: "passkey", credentialId: parsed.w }
              : { kind: "recovery", recoveryPublicKey: parsed.w },
        };
        return session.expiresAt.getTime() > now.getTime() ? session : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
