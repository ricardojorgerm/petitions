// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * How the administrator changes the site's limits. A change is an action like a moderation decision: bound to a fresh
 * passkey assertion, checked against a site-wide revision, kept with its evidence and logged publicly as a `limits`
 * entry with the new values and the day. It applies at once.
 */
import { isTimeZone, slotDividesDay } from "../../dates.ts";
import type { CoreContext } from "../../context.ts";
import { today } from "../../context.ts";
import { err, ok, type Result } from "../../result.ts";
import type { LimitValues, ProtocolParameters, SiteLimits } from "../../rows.ts";
import { ceilingsBroken, emailSlotRoom, LIMIT_BOUNDS, protocolBounds, type NumericLimit } from "../../config.ts";
import { queueTransparencyEntry } from "../site/logs.ts";
import type { ChallengeClaim } from "./signed-action.ts";

/** At most this many exempt domains, each a plain lower-case host name. */
const MAX_EXEMPT_DOMAINS = 200;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** The rule a set of limits breaks, by name, with what its message names. */
export type LimitsIssue =
  | { rule: "invalid" | "slot" }
  | { rule: "domain"; domain: string }
  | { rule: "above"; limit: NumericLimit | "slotMinutes"; ceiling: string; max: number };

/** The first rule `values` break; undefined when they hold. A limit inside another is never above it. */
export function limitsIssue(context: Pick<CoreContext, "config">, values: LimitValues): LimitsIssue | undefined {
  const protocol = values.nextProtocol;
  const outside = (value: number | null, bound: { min: number; max: number; nullable?: boolean }) =>
    value === null ? !bound.nullable : !Number.isInteger(value) || value < bound.min || value > bound.max;
  if (
    typeof protocol !== "object" ||
    protocol === null ||
    Object.entries(protocolBounds(context.config)).some(([key, bound]) =>
      outside(protocol[key as keyof ProtocolParameters], bound),
    ) ||
    Object.entries(LIMIT_BOUNDS).some(([key, bound]) => outside(values[key as NumericLimit], bound)) ||
    typeof values.guestSignatures !== "boolean" ||
    !isTimeZone(values.timeZone) ||
    !Array.isArray(values.exemptDomains) ||
    values.exemptDomains.length > MAX_EXEMPT_DOMAINS ||
    new Set(values.exemptDomains).size !== values.exemptDomains.length
  )
    return { rule: "invalid" };
  if (!slotDividesDay(protocol.slotMinutes)) return { rule: "slot" };
  // The slot the config file started with passed the same rule (`windowIssues`).
  const windows = context.config.windows;
  const slowest =
    windows.emailDelayMinutes.max > windows.emailPrivateDelayMinutes.max ? "emailDelay" : "emailPrivateDelay";
  const room = Math.floor(emailSlotRoom(windows));
  if (protocol.slotMinutes > room)
    return {
      rule: "above",
      limit: "slotMinutes",
      ceiling: `(windows.pendingSignatureHours × 60 − windows.${slowest}Minutes.max) ÷ 2`,
      max: room,
    };
  // A setting of the config file alone is named as the file names it.
  const inForce = { ...context.config.rateLimits, ...values };
  const [above] = ceilingsBroken((setting) => inForce[setting]);
  if (above)
    return {
      rule: "above",
      ...above,
      ceiling: above.ceiling in LIMIT_BOUNDS ? above.ceiling : `rateLimits.${above.ceiling}`,
    };
  const domain = values.exemptDomains.find((domain) => typeof domain !== "string" || !DOMAIN.test(domain));
  return domain === undefined ? undefined : { rule: "domain", domain: String(domain) };
}

export interface LimitChangeRequest {
  values: LimitValues;
  expectedRevision: number;
  credentialId: string;
  /** The verified assertion, as JSON. */
  evidence: string;
  nonceHash?: Uint8Array;
  requestHash?: Uint8Array;
  /** Uses the administrator's challenge up in this change's transaction (`signedAdminAction`). */
  claim: ChallengeClaim;
}

export async function changeLimits(
  context: CoreContext,
  request: LimitChangeRequest,
): Promise<Result<SiteLimits, "limits-stale" | "request-invalid" | "challenge-invalid">> {
  if (limitsIssue(context, request.values)) return err("request-invalid");
  const day = today(context);
  return context.storage.transaction(async (transaction) => {
    // Shared, against publication: the entry queued below is in the queue before its slot is appended.
    await transaction.lockAnonymousIntakeShared();
    if (!(await request.claim(transaction))) return err("challenge-invalid" as const);
    const current = await transaction.lockSiteLimits();
    if (current.revision !== request.expectedRevision) return err("limits-stale" as const);
    const next: SiteLimits = { values: request.values, revision: current.revision + 1 };
    await transaction.setSiteLimits(next);
    await transaction.insertLimitChange({
      id: context.random.uuid(),
      values: request.values,
      revision: next.revision,
      credentialId: request.credentialId,
      evidence: request.evidence,
      day,
      nonceHash: request.nonceHash ?? null,
      requestHash: request.requestHash ?? null,
    });
    await queueTransparencyEntry(context, transaction, "limits", null, request.values);
    return ok(next);
  });
}
