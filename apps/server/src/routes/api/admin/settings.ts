// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The administrator's settings: the automated checks' health, the operational limits and the group renewal. */
import { Hono } from "hono";
import { z } from "zod";
import {
  challengePurpose,
  issueChallenge,
  changeLimits,
  currentLimits,
  defaultLimits,
  LIMIT_BOUNDS,
  limitsIssue,
  MEMBERS_GROUP,
  ok,
  protocolBounds,
  renewalStatus,
  signedAdminAction,
  SITE_WIDE,
  startRenewal,
  today,
} from "@petitions/core";
import { RENEWAL_OVERLAP_DAYS } from "@petitions/core/constants";
import { limitsChallenge, renewalChallenge, toBase64Url, toHex } from "@petitions/crypto";
import type { ServerDependencies } from "../../../dependencies.ts";
import { bytes, errorResponse, readJson, type AppEnvironment } from "../../../http.ts";
import { sameRequest } from "./exact-retry.ts";

// The hard bounds are checked by limitsIssue (LIMIT_BOUNDS); this is only the shape.
const count = z.number().int();
const limitsSchema = z.object({
  values: z.object({
    accountsPerDay: count.nullable(),
    publicationsPerDay: count.nullable(),
    admissionsPerDay: count,
    admissionsPerDomainPerDay: count,
    exemptDomains: z.array(z.string().max(253)).max(200),
    emailAdmissionsPerAddressPerWeek: count,
    emailsPerAddressPerWeek: count,
    guestSignatures: z.boolean(),
    guestTicketsPerDay: count,
    guestTicketsPerAddressPerWeek: count,
    requestsPerIpPerMinute: count,
    maxOutstandingChallenges: count,
    timeZone: z.string().max(64),
    nextProtocol: z.object({
      anonymityFloor: count,
      slotMinutes: count,
      ticketsPerDevicePerWeek: count,
      ticketSlotsPerAccount: count,
    }),
  }),
  expectedRevision: z.number().int().min(0),
  nonce: bytes,
  assertion: z.unknown(),
});

/** What a refused change says: the slot's own label states its rule. */
const RULE_MESSAGES = {
  invalid: "error.request-invalid",
  slot: "admin.protocol.slot",
  above: "admin.limits.above",
  domain: "admin.limits.domain",
} as const;

const renewalSchema = z.object({
  overlapDays: z.number().int(),
  closeAtSize: z.number().int().nullable(),
  nonce: bytes,
  assertion: z.unknown(),
});

/** The checks' health, the limits and the renewal; mounted behind the administrator's guard. */
export function adminSettingsRoutes(dependencies: ServerDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const { context, config } = dependencies;
  const { storage } = context;

  /** Whether automated checks run here, and how they are doing; absent when no module provides them. */
  app.get("/checks", async (c) => {
    const status = await dependencies.hook(
      "moderation checks status",
      dependencies.moderationChecks?.status(),
      undefined,
    );
    return c.json({ checks: status ?? null });
  });

  /** The limits in force, their defaults, each field's bounds and label, today's counts and the changes made. */
  app.get("/limits", async (c) => {
    const day = today(context);
    const top = await storage.topBudgetSpender("admission-domain", day);
    return c.json({
      limits: await currentLimits(context),
      defaults: defaultLimits(context),
      fields: { limits: LIMIT_BOUNDS, protocol: protocolBounds(config) },
      today: {
        accounts: await storage.countAccountsCreatedOn(day),
        publications: await storage.countPublicationsOn(day),
        admissions: await storage.budgetSpent("admission", SITE_WIDE, day),
        // The busiest email domain, never named: its count and a short keyed hash.
        topDomain: top ? { admitted: top.spent, key: toHex(top.key).slice(0, 8) } : null,
      },
      // The protocol parameters each announced epoch keeps, newest first.
      epochs: (await storage.listTicketKeys())
        .filter((key) => key.protocol)
        .map(({ epochId, issueFrom, protocol }) => ({ epochId, issueFrom: issueFrom.toISOString(), protocol }))
        .sort((left, right) => right.issueFrom.localeCompare(left.issueFrom)),
      changes: (await storage.listLimitChanges(50)).map(({ values, day, credentialId }) => ({
        values,
        day,
        credentialId,
      })),
    });
  });

  app.post("/limits/nonce", async (c) =>
    c.json({ nonce: toBase64Url(await issueChallenge(context, challengePurpose.limits)) }),
  );

  /** A change to the limits: one passkey prompt bound to the new values and the revision they replace. */
  app.post("/limits", async (c) => {
    const body = await readJson(c, limitsSchema);
    if (!body) return errorResponse(c, "request-invalid");
    // A change that breaks a rule is answered with that rule, naming the limits by their labels on the page.
    const issue = limitsIssue(context, body.values);
    if (issue) {
      const t = c.get("t");
      const fields: Readonly<Record<string, { label: string }>> = { ...LIMIT_BOUNDS, ...protocolBounds(config) };
      const params = Object.fromEntries(
        Object.entries(issue).map(([name, value]) => [
          name,
          typeof value === "string" && fields[value] ? t.t(fields[value].label) : value,
        ]),
      );
      const message = t.t(RULE_MESSAGES[issue.rule], params);
      return c.json({ error: "request-invalid", message }, 400);
    }
    const result = await signedAdminAction(context, {
      purpose: challengePurpose.limits,
      nonce: body.nonce,
      assertion: body.assertion,
      request: { values: body.values, expectedRevision: body.expectedRevision },
      challenge: limitsChallenge,
      recorded: async ({ nonceHash, requestHash }) => {
        const recorded = sameRequest(await storage.findLimitChangeByNonce(nonceHash), requestHash);
        return recorded && { revision: recorded.revision };
      },
      run: async ({ credentialId, evidence, nonceHash, requestHash, claim }) => {
        const changed = await changeLimits(context, {
          values: body.values,
          expectedRevision: body.expectedRevision,
          credentialId,
          evidence,
          nonceHash,
          requestHash,
          claim,
        });
        return changed.ok ? ok({ revision: changed.value.revision }) : changed;
      },
    });
    if (!result.ok) return errorResponse(c, result.error);
    // The per-address request rate and the time zone apply at once; an exact retry refreshes too, as the
    // first request may have stopped before its own refresh.
    await dependencies.refreshLimits();
    return c.json(result.value);
  });

  /** The group's generations: sizes, the overlap in progress and its bounds. */
  app.get("/renewal", async (c) => {
    return c.json({
      generations: await renewalStatus(context),
      overlapDays: RENEWAL_OVERLAP_DAYS,
      anonymityFloor: context.settings().anonymityFloor,
      capacity: 2 ** config.treeDepth,
    });
  });

  app.post("/renewal/nonce", async (c) =>
    c.json({ nonce: toBase64Url(await issueChallenge(context, challengePurpose.renewal)) }),
  );

  /** Starts a renewal: one passkey prompt bound to the overlap and the size; logged as `group-renewal`. */
  app.post("/renewal", async (c) => {
    const body = await readJson(c, renewalSchema);
    if (!body) return errorResponse(c, "request-invalid");
    // A renewal is not repeatable, so it keeps no record for an exact retry: a second answer to the same
    // challenge finds it used.
    const result = await signedAdminAction(context, {
      purpose: challengePurpose.renewal,
      nonce: body.nonce,
      assertion: body.assertion,
      request: { family: MEMBERS_GROUP, overlapDays: body.overlapDays, closeAtSize: body.closeAtSize },
      challenge: renewalChallenge,
      run: ({ credentialId, evidence, claim }) =>
        startRenewal(context, {
          overlapDays: body.overlapDays,
          closeAtSize: body.closeAtSize,
          credentialId,
          evidence,
          claim,
        }),
    });
    return result.ok ? c.json(result.value) : errorResponse(c, result.error);
  });

  return app;
}
