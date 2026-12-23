// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signatures and withdrawals, for members and guests, and the withdrawal emails. Every answer goes through
 * uniformResponse() alone (`uniformRoute`).
 */
import { Hono } from "hono";
import { z } from "zod";
import { toBase64Url } from "@petitions/crypto/primitives";
import {
  issueWithdrawalEmail,
  requestWithdrawalChallenge,
  submitSignature,
  submitWithdrawal,
  submitGuestWithdrawal,
  issueGuestWithdrawalEmail,
} from "@petitions/core";
import type { ServerDependencies } from "../../../dependencies.ts";
import { bytes, errorResponse, type AppEnvironment } from "../../../http.ts";
import { guestEmailSchema, proofSchema, ticketSchema, isRateLimited, uniformRoute } from "./shared.ts";

const submitSchema = z.object({
  petitionId: z.uuid(),
  versionHash: bytes,
  ciphertext: bytes,
  ticket: ticketSchema,
  proof: proofSchema,
});
const withdrawSchema = z.object({
  petitionId: z.uuid(),
  challenge: bytes,
  proof: proofSchema,
});
const guestWithdrawSchema = z.object({
  petitionId: z.uuid(),
  ticket: ticketSchema,
  secret: bytes,
});
const withdrawalEmailSchema = z.object({
  email: z.string().max(254),
  pendingId: z.string().max(64),
  morePrivate: z.boolean(),
  locale: z.string().max(35).optional(),
  epochId: z.string().max(20).optional(),
  admissionBlinded: bytes.optional(),
});

export function submissionRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;

  /** A member's submission: the same schema, limit and answer as a guest's; only the service differs. */
  app.post(
    "/submissions",
    uniformRoute(dependencies, {
      kind: "submission",
      schema: submitSchema,
      invalid: "request-invalid",
      run: (body) => submitSignature(context, "member", body),
    }),
  );

  /** A withdrawal confirmed by email: names no petition; the same answer and quota as ticket emails. */
  app.post(
    "/withdrawals/email",
    uniformRoute(dependencies, {
      kind: "email",
      schema: withdrawalEmailSchema,
      invalid: "email-invalid",
      run: (body) => issueWithdrawalEmail(context, body),
    }),
  );

  /** A guest's submission: a ticket from the guest signing email, and a proof over the guest's throwaway group. */
  app.post(
    "/submissions/guest",
    uniformRoute(dependencies, {
      kind: "submission",
      schema: submitSchema,
      invalid: "request-invalid",
      run: (body) => submitSignature(context, "guest", body),
    }),
  );

  /** A guest withdrawal ticket by email: names no petition; the ordinary send quota; never switched off. */
  app.post(
    "/withdrawals/guest-email",
    uniformRoute(dependencies, {
      kind: "email",
      schema: guestEmailSchema,
      invalid: "email-invalid",
      run: (body) => issueGuestWithdrawalEmail(context, body),
    }),
  );

  /** A guest's notice: the withdrawal secret, sealed to the author, and a guest withdrawal ticket. */
  app.post(
    "/withdrawals/guest",
    uniformRoute(dependencies, {
      kind: "withdrawal",
      schema: guestWithdrawSchema,
      invalid: "request-invalid",
      run: (body) => submitGuestWithdrawal(context, body),
    }),
  );

  app.post("/withdrawals/challenge", async (c) => {
    if (isRateLimited(c, dependencies)) return errorResponse(c, "rate-limited");
    return c.json({
      challenge: toBase64Url(await requestWithdrawalChallenge(context)),
    });
  });

  app.post(
    "/withdrawals",
    uniformRoute(dependencies, {
      kind: "withdrawal",
      schema: withdrawSchema,
      invalid: "request-invalid",
      run: (body) => submitWithdrawal(context, body),
    }),
  );

  return app;
}
