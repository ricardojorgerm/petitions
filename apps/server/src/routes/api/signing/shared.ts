// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What the signing apps share: the rate limit by address, the proof's shape, the guest email's request, and the
 * one handler of every no-oracle route.
 */
import type { Handler } from "hono";
import { z } from "zod";
import { currentLimits, err, SITE_WIDE, today, type Budget, type ErrorCode, type Result } from "@petitions/core";
import type { ServerDependencies } from "../../../dependencies.ts";
import { ownPolicy } from "../../../security/route-policy.ts";
import { bytes, errorResponse, rateLimit, readJson, type AppContext, type AppEnvironment } from "../../../http.ts";
import { uniformResponse, waitForFloor, type UniformKind } from "../../../uniform.ts";

/** Whether this request's address has used up its allowance under its route's policy (`ownPolicy`). */
export const isRateLimited = (c: AppContext, dependencies: ServerDependencies) =>
  !rateLimit(c, dependencies, ownPolicy(c)!).ok;

/** The day each site-wide budget's full line was last written, by the dependencies of the app that wrote it. */
const fullBudgetAlerts = new WeakMap<ServerDependencies, Map<Budget, string>>();

/**
 * After a "busy" answer: one content-free line for each site-wide budget whose cap is reached today, the first time
 * that day (in memory, so once per process), with the cap and the setting to raise. Group places report admissions
 * only the day after. With no site-wide budget full, an email domain's share refused: one line, never naming it.
 */
export async function alertFullBudgets(dependencies: ServerDependencies): Promise<void> {
  const { context, alert } = dependencies;
  const alerted = fullBudgetAlerts.get(dependencies) ?? new Map<Budget, string>();
  fullBudgetAlerts.set(dependencies, alerted);
  const day = today(context);
  const { rateLimits } = context.config;
  const { values: limits } = await currentLimits(context);
  let domainShare = true;
  for (const [budget, cap, setting] of [
    ["signing-email", rateLimits.signingEmailsPerDay, "rateLimits.signingEmailsPerDay"],
    ["withdrawal-email", rateLimits.withdrawalEmailsPerDay, "rateLimits.withdrawalEmailsPerDay"],
    ["guest-email", limits.guestTicketsPerDay, "guestTicketsPerDay"],
    ["admission", limits.admissionsPerDay, "admissionsPerDay"],
    ["admission-domain", limits.admissionsPerDomainPerDay, "admissionsPerDomainPerDay"],
  ] as const) {
    const full =
      budget === "admission-domain" ? domainShare : (await context.storage.budgetSpent(budget, SITE_WIDE, day)) >= cap;
    if (!full) continue;
    domainShare = false;
    if (alerted.get(budget) === day) continue;
    alerted.set(budget, day);
    alert(`budget-full budget=${budget} cap=${cap} setting=${setting}`);
  }
}

/** One decimal field element of a proof, with room above the longest canonical one (78 digits). */
const proofScalar = z.string().max(100);
export const proofSchema = z.object({
  merkleTreeDepth: z.number().int(),
  merkleTreeRoot: proofScalar,
  nullifier: proofScalar,
  message: proofScalar,
  scope: proofScalar,
  points: z.tuple([
    proofScalar,
    proofScalar,
    proofScalar,
    proofScalar,
    proofScalar,
    proofScalar,
    proofScalar,
    proofScalar,
  ]),
});
/** A ticket as a request spends it: its epoch and salt, and the blind signature with its RFC 9474 prefix. */
export const ticketSchema = z.object({
  epochId: z.string().max(20),
  salt: bytes,
  randomizer: bytes,
  signature: bytes,
});
export const guestEmailSchema = z.object({
  epochId: z.string().max(20),
  blinded: bytes,
  email: z.string().max(254),
  morePrivate: z.boolean(),
  locale: z.string().max(35).optional(),
  pendingId: z.string().max(64),
});

/** What an anonymous write's service answers: its value, or the error the answer carries. */
type Outcome<T> = Result<T, ErrorCode>;

/** One anonymous write: its body and the service that takes it. */
interface WriteRoute<S extends z.ZodType, T> {
  schema: S;
  /** The error for a body that does not match `schema`. */
  invalid: ErrorCode;
  run: (body: z.infer<S>) => Promise<Outcome<T>>;
}

/**
 * What every anonymous write does first: the address limit, then its body and service when its turn comes
 * (`writeTurn`), which throws `Busy` under more load than the server takes.
 */
async function taken<S extends z.ZodType, T>(
  c: AppContext,
  dependencies: ServerDependencies,
  route: WriteRoute<S, T>,
): Promise<Outcome<T>> {
  if (isRateLimited(c, dependencies)) return err("rate-limited");
  // Received before the turn, so a slow sender holds none; checked within it, so a refusal costs no decoding.
  await c.req.text();
  return dependencies.writeTurn(async () => {
    const body = await readJson(c, route.schema);
    return body ? route.run(body) : err(route.invalid);
  });
}

/** An anonymous write that answers in the open: a refusal as its error, else `answer` of the service's value. */
export function writeRoute<S extends z.ZodType, T>(
  dependencies: ServerDependencies,
  route: WriteRoute<S, T> & { answer: (value: T) => object },
): Handler<AppEnvironment> {
  return async (c) => {
    const outcome = await taken(c, dependencies, route);
    return outcome.ok ? c.json(route.answer(outcome.value)) : errorResponse(c, outcome.error);
  };
}

/** One no-oracle route: a write whose every valid request gets the fixed answer of its `kind`. */
interface UniformRoute<S extends z.ZodType> extends WriteRoute<S, unknown> {
  kind: UniformKind;
}

/**
 * The handler of a submission, withdrawal or email route: the write (`taken`), then the padded answer, which
 * every outcome goes through. A service that fails waits for the floor too, and the sub-app's error handler then
 * answers: a busy scratch node, or a server with no turn left, as "busy".
 */
export function uniformRoute<S extends z.ZodType>(
  dependencies: ServerDependencies,
  route: UniformRoute<S>,
): Handler<AppEnvironment> {
  const { config } = dependencies;
  return async (c) => {
    const startedAt = performance.now();
    const floor = config.submission.responseFloorMilliseconds;
    const outcome = await taken(c, dependencies, route).catch(async (error: unknown) => {
      await waitForFloor(startedAt, floor);
      throw error;
    });
    // Within the padded time, so the answer's timing says nothing more.
    if (!outcome.ok && outcome.error === "busy")
      await alertFullBudgets(dependencies).catch(() => dependencies.alert("budget-alert-failed"));
    return uniformResponse(route.kind, startedAt, floor, outcome, (error) => errorResponse(c, error));
  };
}
