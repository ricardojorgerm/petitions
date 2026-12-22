// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What a single-use challenge is for. A challenge is consumed only under the purpose it was issued for, so two
 * purposes must never spell the same string: each is made here, and nothing else can make one (the brand). The part
 * before the first ":" is the purpose's kind, which the outstanding-challenge ceiling counts by.
 */
import { z } from "zod";

declare const brand: unique symbol;
export type ChallengePurpose = string & { readonly [brand]: true };

const fixed = (purpose: string) => purpose as ChallengePurpose;

/** A purpose scoped to one petition: a petition id is a UUID, so no scope can run into another purpose. */
function petition(kind: string) {
  return (petitionId: string): ChallengePurpose => {
    if (!z.uuid().safeParse(petitionId).success) throw new RangeError(`not a petition id: ${kind}`);
    return `${kind}:${petitionId}` as ChallengePurpose;
  };
}

/** A purpose scoped to the account the session holds (never one the request names). */
function account(kind: string) {
  return (accountId: string): ChallengePurpose => {
    if (!accountId) throw new RangeError(`no account: ${kind}`);
    return `${kind}:${accountId}` as ChallengePurpose;
  };
}

const MODULE_ID = /^[a-z][a-z0-9-]*$/;

export const challengePurpose = {
  login: fixed("login"),
  registerNew: fixed("register-new"),
  registerAdd: account("register-add"),
  recovery: fixed("recovery"),
  withdraw: fixed("withdraw"),
  report: fixed("report"),
  lifecycle: petition("lifecycle"),
  goals: petition("goals"),
  petitionUpdate: petition("petition-update"),
  export: petition("export"),
  /** The administrator's decision on one or several petitions. */
  moderationBatch: fixed("moderation-batch"),
  limits: fixed("limits"),
  renewal: fixed("renewal"),
  /**
   * A deployment module's own action, under its id and, optionally, the account the session holds. All
   * modules share the kind "module", so none can take another kind's share of the ceiling.
   */
  module(moduleId: string, accountId?: string): ChallengePurpose {
    if (!MODULE_ID.test(moduleId) || accountId === "") throw new RangeError("not a module purpose");
    return `module:${moduleId}${accountId === undefined ? "" : `:${accountId}`}` as ChallengePurpose;
  },
} as const;
