// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Reports, each with an account's anonymous proof. */
import { Hono } from "hono";
import { z } from "zod";
import { toBase64Url } from "@petitions/crypto/primitives";
import { err, requestReportChallenge, fileReport, REPORT_REASONS, slugFromReference, written } from "@petitions/core";
import { announceReport, type ServerDependencies } from "../../../dependencies.ts";
import { bytes, errorResponse, type AppEnvironment } from "../../../http.ts";
import { proofSchema, isRateLimited, writeRoute } from "./shared.ts";

const reportSchema = z.object({
  petition: z.string().max(200),
  reason: z.enum(REPORT_REASONS),
  details: written.report.details,
  day: z.string().max(10),
  slot: z.number().int().min(0).max(100),
  challenge: bytes,
  proof: proofSchema,
});

export function reportRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context } = dependencies;

  // Reports (see `fileReport`): an account's anonymous proof, a few slots a day, and the address limit.
  app.post("/reports/challenge", async (c) => {
    if (isRateLimited(c, dependencies)) return errorResponse(c, "rate-limited");
    const { challenge, day } = await requestReportChallenge(context);
    return c.json({ challenge: toBase64Url(challenge), day });
  });

  app.post(
    "/reports",
    writeRoute(dependencies, {
      schema: reportSchema,
      invalid: "request-invalid",
      run: async (body) => {
        const petition = await context.storage.getPetitionBySlug(slugFromReference(body.petition));
        if (!petition) return err("petition-not-found");
        const result = await fileReport(context, { ...body, petitionId: petition.id });
        if (result.ok)
          await announceReport(dependencies, { petitionId: petition.id, fromAuthor: false, ...result.value });
        return result;
      },
      answer: () => ({ ok: true }),
    }),
  );

  return app;
}
