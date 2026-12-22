// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The administration API, under /api/account/admin and behind the account session. Not listed on the developers
 * page. An action that changes what the public sees, or who administers, needs a fresh passkey assertion bound to
 * it; sorting the queue changes nothing public and can be undone, so a recently verified session is enough.
 */
import { Hono } from "hono";
import { z } from "zod";
import {
  accountSignature,
  completeAdministratorHandoff,
  freshSession,
  isActiveAdministrator,
  MODERATION_POLICY_VERSION,
  recoveryKeys,
  written,
} from "@petitions/core";
import { fromBase64Url, verifyKeyringWrite } from "@petitions/crypto";
import type { ServerDependencies } from "../dependencies.ts";
import { errorResponse, readJson, type SignedInContext, type SignedInEnvironment } from "../http.ts";
import { clientMessages } from "./pages/messages.ts";
import { adminModerationRoutes } from "./admin/moderation.ts";
import { adminQueueRoutes } from "./admin/queue.ts";
import { adminSettingsRoutes } from "./admin/settings.ts";

const recoverySchema = written.keyring.recovery;

const handoffSchema = z.object({
  revision: z.number().int().positive(),
  recovery: recoverySchema,
  writeSignature: accountSignature,
});

export function adminRoutes(dependencies: ServerDependencies): Hono<SignedInEnvironment> {
  const app = new Hono<SignedInEnvironment>();
  const { context } = dependencies;
  const { storage } = context;
  const session = (c: SignedInContext) => c.get("session");

  /** For the account page: whether to load the administration section. Says nothing to anyone else. */
  app.get("/status", async (c) => {
    const administrator = await storage.getAdministrator();
    const isAccount = administrator?.accountId === session(c).accountId;
    return c.json({
      administrator: isAccount && !administrator.setupPending,
      setupPending: isAccount && administrator.setupPending,
      policyVersion: MODERATION_POLICY_VERSION,
    });
  });

  /**
   * The handoff: from a session verified with the passkey just added on this device (not the printed
   * code), the browser's new recovery verifier and wrap replace the printed code, signed with the
   * account's write key. One transaction keeps only this passkey and opens the role.
   */
  app.post("/handoff", async (c) => {
    const body = await readJson(c, handoffSchema);
    if (!body) return errorResponse(c, "keyring-invalid");
    const current = c.get("session");
    if (current?.verifiedWith.kind !== "passkey" || !freshSession(current, context))
      return errorResponse(c, "session-stale");
    const keyring = await storage.getKeyring(current.accountId);
    if (!keyring) return errorResponse(c, "not-administrator");
    const signed = { accountId: current.accountId, revision: body.revision, recovery: body.recovery };
    if (!(await verifyKeyringWrite(keyring.writePublicKey, signed, fromBase64Url(body.writeSignature))))
      return errorResponse(c, "keyring-unsigned");
    const result = await completeAdministratorHandoff(context, {
      accountId: current.accountId,
      credentialId: current.verifiedWith.credentialId,
      revision: body.revision,
      recovery: recoveryKeys(body.recovery),
    });
    return result.ok ? c.json({ ok: true }) : errorResponse(c, result.error);
  });

  /** The administration section's strings, kept out of the public account page. */
  app.get("/messages", async (c) => {
    const administrator = await storage.getAdministrator();
    if (administrator?.accountId !== session(c).accountId) return errorResponse(c, "not-administrator");
    return c.json(clientMessages(dependencies, c.get("t").locale, "administration"));
  });

  // Everything below is for the administrator only, after the handoff.
  app.use("*", async (c, next) => {
    if (!(await isActiveAdministrator(context, session(c).accountId))) return errorResponse(c, "not-administrator");
    await next();
  });

  app.route("/", adminQueueRoutes(dependencies));
  app.route("/", adminSettingsRoutes(dependencies));
  app.route("/", adminModerationRoutes(dependencies));
  return app;
}
