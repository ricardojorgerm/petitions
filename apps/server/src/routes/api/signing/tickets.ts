// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Tickets and joining the group: the epochs' keys, the ticket emails for members and guests, the weekly
 * allowance, admission and its upgrade after a guest signature, and a move into a newer generation.
 */
import { Hono } from "hono";
import { z } from "zod";
import { toBase64Url } from "@petitions/crypto/primitives";
import {
  issueWithEmail,
  admit,
  migrate,
  issueAllowance,
  issueGuestEmail,
  upgradeAdmission,
  KEY_PURPOSES,
} from "@petitions/core";
import { publicReadContext, type ServerDependencies } from "../../../dependencies.ts";
import { bytes, type AppEnvironment } from "../../../http.ts";
import { guestEmailSchema, proofSchema, ticketSchema, uniformRoute, writeRoute, alertFullBudgets } from "./shared.ts";

/** A member's ticket email: the guest's request, and the blinded admission ticket that joins the group. */
const emailSchema = guestEmailSchema.extend({ admissionBlinded: bytes.optional() });
const allowanceSchema = z.object({
  epochId: z.string().max(20),
  slot: z.number().int().min(0).max(100),
  proof: proofSchema,
  blinded: z.array(bytes).max(20),
});
const admissionSchema = z.object({
  commitment: z.string().max(80),
  ticket: ticketSchema,
});

const decimal = z.string().regex(/^[0-9]{1,80}$/);
const migrationSchema = z.object({
  groupId: z.string().max(40),
  commitment: z.string().max(80),
  migration: z.object({
    publicKey: z.tuple([decimal, decimal]),
    signature: z.object({ R8: z.tuple([decimal, decimal]), S: decimal }),
  }),
});
const admissionUpgradeSchema = z.object({
  capsule: bytes,
  epochId: z.string().max(20),
  admissionBlinded: bytes,
});

export function ticketRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;

  app.get("/tickets/keys", async (c) => {
    const keys = await publicReadContext(dependencies).storage.listTicketKeys();
    c.header("cache-control", "public, max-age=300");
    return c.json({
      keys: keys.map((key) => ({
        epochId: key.epochId,
        issueFrom: key.issueFrom.toISOString(),
        issueUntil: key.issueUntil.toISOString(),
        redeemUntil: key.redeemUntil.toISOString(),
        // Each purpose's key, base64url SPKI.
        keys: Object.fromEntries(
          KEY_PURPOSES.map((purpose) => [purpose, toBase64Url(key.keys[purpose].publicKeySpki)]),
        ),
        destroyed: key.destroyed,
      })),
    });
  });

  /** The same body, headers and time for every valid request, a spent mailbox quota included. */
  app.post(
    "/tickets/email",
    uniformRoute(dependencies, {
      kind: "email",
      schema: emailSchema,
      invalid: "blinded-invalid",
      run: (body) => issueWithEmail(context, body),
    }),
  );

  /** The weekly allowance: one anonymous request per epoch and device slot. */
  app.post(
    "/tickets/allowance",
    writeRoute(dependencies, {
      schema: allowanceSchema,
      invalid: "allowance-invalid",
      run: (body) => issueAllowance(context, body),
      answer: ({ blindSignatures }) => ({
        blindSignatures: blindSignatures.map((signature) => toBase64Url(signature)),
      }),
    }),
  );

  /** Admission: carries no session, account or petition; idempotent. */
  app.post(
    "/admissions",
    writeRoute(dependencies, {
      schema: admissionSchema,
      invalid: "admission-invalid",
      run: (body) => admit(context, body),
      // Only to this requester, while their slot is open: what they need to prove at once.
      answer: (group) => ({ ok: true, group: group ?? null }),
    }),
  );

  /**
   * A member of an older group generation moves into the newest during a renewal, signed with
   * its own identity: no session, account or petition. Counted with the day's admissions.
   */
  app.post(
    "/migrations",
    writeRoute(dependencies, {
      schema: migrationSchema,
      invalid: "migration-invalid",
      run: (body) => migrate(context, body),
      answer: (group) => ({ ok: true, group: group ?? null }),
    }),
  );

  /**
   * A guest's signing email: a ticket from the epoch's guest key, the mailbox key and a mailbox capsule, all
   * only in the delayed, generic email. The same body, headers and time as the member's route.
   */
  app.post(
    "/tickets/guest-email",
    uniformRoute(dependencies, {
      kind: "email",
      schema: guestEmailSchema,
      invalid: "email-invalid",
      run: (body) => issueGuestEmail(context, body),
    }),
  );

  /**
   * Joining the group right after a guest signature, with the mailbox capsule from its link instead of a
   * second email: no session, account or petition. Counted like an admission email.
   */
  app.post(
    "/admissions/upgrade",
    writeRoute(dependencies, {
      schema: admissionUpgradeSchema,
      invalid: "admission-invalid",
      run: async (body) => {
        const result = await upgradeAdmission(context, body);
        if (!result.ok && result.error === "busy")
          await alertFullBudgets(dependencies).catch(() => dependencies.alert("budget-alert-failed"));
        return result;
      },
      answer: (signature) => ({ admissionSignature: toBase64Url(signature) }),
    }),
  );

  return app;
}
