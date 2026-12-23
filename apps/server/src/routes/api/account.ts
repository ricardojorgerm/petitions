// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Account management (session required). Keyrings, vault and draft blobs are opaque ciphertext; the profile is the
 * only readable data and is public. The rules of every write are core's account services; these handlers parse,
 * call one and answer.
 */
import { Hono } from "hono";
import { toBase64Url } from "@petitions/crypto/primitives";
import {
  blobWriteSchema,
  deleteOwnAccount,
  keyringWriteSchema,
  profileSchema,
  removeBlob,
  removePasskey,
  removeProfile,
  saveBlob,
  saveProfile,
  today,
  verifiedByRecoveryCode,
  writeKeyring,
  type BlobKind,
} from "@petitions/core";
import type { ServerDependencies } from "../../dependencies.ts";
import { errorResponse, readJson, requireSession, type SignedInContext, type SignedInEnvironment } from "../../http.ts";
import { adminRoutes } from "./admin.ts";
import { endSession, keyringSnapshot, startSession } from "./auth.ts";

export function accountRoutes(dependencies: ServerDependencies): Hono<SignedInEnvironment> {
  const app = new Hono<SignedInEnvironment>();
  const { context } = dependencies;
  const { storage } = context;

  app.use("*", requireSession);
  const accountId = (c: SignedInContext) => c.get("session").accountId;
  app.route("/admin", adminRoutes(dependencies));
  /**
   * The account's own identity as visitors see it, with its handle so page extensions can recognise it. From the
   * profile the caller already read, so both describe the same version of it.
   */
  const identityFor = async (id: string, profile: { displayName: string; handle: string } | undefined) => {
    if (!profile) return null;
    const identity = await dependencies.hook(
      "author identity",
      dependencies.resolveAuthorIdentity?.({ accountId: id }),
      undefined,
    );
    return { ...(identity ?? { name: profile.displayName, status: "unverified" as const }), handle: profile.handle };
  };

  app.get("/", async (c) => {
    const id = accountId(c);
    const { verifiedWith } = c.get("session");
    const account = await storage.getAccount(id);
    if (!account) return errorResponse(c, "session-needed");
    const keyring = await storage.getKeyring(id);
    const profile = await storage.getProfileByAccount(id);
    return c.json({
      accountId: id,
      // The passkeys' user handle, so this page can tell the passkey manager the account's current name.
      userHandle: toBase64Url(account.userHandle),
      createdDay: account.createdDay,
      // By the site's clock: an account made today has just been shown its recovery code.
      createdToday: account.createdDay === today(context),
      credentials: (await storage.listCredentials(id)).map((credential) => ({
        id: credential.id,
        createdDay: credential.createdDay,
        prfCapable: credential.prfCapable,
        hasWrap: Boolean(keyring?.passkeyWraps[credential.id]),
      })),
      // The passkey this session was verified with; null after a recovery-code sign-in.
      verifiedWithPasskey: verifiedWith.kind === "passkey" ? verifiedWith.credentialId : null,
      // Every keyring is made with its recovery code.
      hasRecovery: Boolean(keyring),
      profile: profile ?? null,
      identity: await identityFor(id, profile),
      petitions: await storage.listPetitionsByAuthor(id),
    });
  });

  /** The deployment modules' own code, named to signed-in browsers alone (lib/site/identity-extension.ts). */
  app.get("/extensions", (c) => c.json(dependencies.pageExtensions ?? []));

  app.get("/keyring/:credentialId", async (c) => {
    const credential = await storage.getCredential(c.req.param("credentialId"));
    if (!credential || credential.accountId !== accountId(c)) return errorResponse(c, "not-found");
    return c.json(await keyringSnapshot(dependencies, credential.accountId, credential.id));
  });

  /** The current keyring, for a conditional write (also after recovery, where no passkey is in use). */
  app.get("/keyring", async (c) => {
    const keyring = await storage.getKeyring(accountId(c));
    return c.json({
      encryptedKeyring: keyring ? toBase64Url(keyring.encryptedKeyring) : null,
      revision: keyring?.revision ?? 0,
    });
  });

  app.put("/keyring", async (c) => {
    const body = await readJson(c, keyringWriteSchema);
    if (!body) return errorResponse(c, "keyring-invalid");
    const session = c.get("session");
    const written = await writeKeyring(context, session, body);
    if (!written.ok) return errorResponse(c, written.error);
    const { revision, newRecovery } = written.value;
    // A recovery session names its code, so a new code needs a new cookie. It keeps the time the user was
    // verified: rotating the code is no new verification, or a recovery session could keep itself fresh.
    const restarted =
      newRecovery && verifiedByRecoveryCode(session)
        ? startSession(
            c,
            dependencies,
            session.accountId,
            { kind: "recovery", recoveryPublicKey: toBase64Url(newRecovery.publicKey) },
            session.userVerifiedAt,
          )
        : {};
    return c.json({ ...restarted, revision });
  });

  app.delete("/credentials/:id", async (c) => {
    const removed = await removePasskey(context, c.get("session"), c.req.param("id"));
    if (!removed.ok) return errorResponse(c, removed.error);
    return c.json({ ok: true });
  });

  const parseBlobKind = (value: string): BlobKind | undefined =>
    value === "vault" || value === "draft" ? value : undefined;
  const parseBlobId = (value: string) => (/^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined);

  app.get("/blobs/:kind", async (c) => {
    const blobKind = parseBlobKind(c.req.param("kind"));
    if (!blobKind) return errorResponse(c, "not-found");
    return c.json({ ids: await storage.listBlobIds(blobKind, accountId(c)) });
  });

  app.get("/blobs/:kind/:id", async (c) => {
    const blobKind = parseBlobKind(c.req.param("kind"));
    const id = parseBlobId(c.req.param("id"));
    if (!blobKind || !id) return errorResponse(c, "not-found");
    const blob = await storage.getBlob(blobKind, accountId(c), id);
    return c.json({ data: blob ? toBase64Url(blob.data) : null, revision: blob?.revision ?? null });
  });

  app.put("/blobs/:kind/:id", async (c) => {
    const kind = parseBlobKind(c.req.param("kind"));
    const id = parseBlobId(c.req.param("id"));
    const body = await readJson(c, blobWriteSchema);
    if (!kind || !id || !body) return errorResponse(c, "blob-invalid");
    const saved = await saveBlob(context, c.get("session"), { ...body, kind, id });
    if (!saved.ok) return errorResponse(c, saved.error, { of: kind });
    return c.json({ revision: saved.value });
  });

  app.delete("/blobs/:kind/:id", async (c) => {
    const kind = parseBlobKind(c.req.param("kind"));
    const id = parseBlobId(c.req.param("id"));
    if (!kind || !id) return errorResponse(c, "not-found");
    const removed = await removeBlob(context, c.get("session"), kind, id);
    if (!removed.ok) return errorResponse(c, removed.error);
    return c.json({ ok: true });
  });

  app.put("/profile", async (c) => {
    const body = await readJson(c, profileSchema);
    if (!body) return errorResponse(c, "profile-invalid");
    const saved = await saveProfile(context, c.get("session"), body, dependencies.validateProfile);
    if (!saved.ok) return errorResponse(c, saved.error);
    return c.json({ ok: true });
  });

  app.delete("/profile", async (c) => {
    const removed = await removeProfile(context, c.get("session"));
    if (!removed.ok) return errorResponse(c, removed.error);
    return c.json({ ok: true });
  });

  app.delete("/", async (c) => {
    const deleted = await deleteOwnAccount(context, c.get("session"));
    if (!deleted.ok) return errorResponse(c, deleted.error);
    endSession(c);
    return c.json({ ok: true });
  });

  return app;
}
