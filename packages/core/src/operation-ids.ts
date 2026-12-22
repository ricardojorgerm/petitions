// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * How an anonymous operation is named in the intake: a prefix for what changes membership or withdraws, the
 * body's own hash for a signature. Stored as written, so the names stay as they are.
 */
import { toHex } from "@petitions/crypto";
import type { IntakeOperation } from "./rows.ts";

type Kind = IntakeOperation["kind"];
const PREFIXES = { admission: "admission:", migration: "migration:", withdrawal: "withdrawal:" } as const;
const PREFIXED_KINDS = Object.keys(PREFIXES) as Exclude<Kind, "submission">[];

/** What every admission's id starts with (`like` takes it with a `%`). */
export const ADMISSION_ID_PREFIX = PREFIXES.admission;

export const admissionOperationId = (tokenHash: Uint8Array) => `${PREFIXES.admission}${toHex(tokenHash)}`;

export const migrationOperationId = (groupId: string, commitment: string) =>
  `${PREFIXES.migration}${groupId}:${commitment}`;

export const withdrawalOperationId = (bodyHash: Uint8Array) => `${PREFIXES.withdrawal}${toHex(bodyHash)}`;

export const signatureOperationId = (submissionHash: Uint8Array) => toHex(submissionHash);

/** The kind of operation an id names. */
export const kindOf = (id: string): Kind =>
  PREFIXED_KINDS.find((kind) => id.startsWith(PREFIXES[kind])) ?? "submission";
