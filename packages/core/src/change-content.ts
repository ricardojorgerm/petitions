// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Typed boundaries for public change rows and their evidence. */
import { isObject } from "@petitions/crypto";

/** The object a change row's content holds; `undefined` when it is not JSON or not an object. */
export function parseChangeObject(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
/** Removal keeps a petition's moderation changes and redacts every other change's content to this. */
export const REMOVAL_KEEPS_KIND = "moderation";
export function removalRedaction(removalId: string): string {
  return JSON.stringify({ redacted: true, removalId });
}
/** The evidence of a change the scheduler made, and of one a moderation action made (the action keeps its own). */
export const SCHEDULE_EVIDENCE = '{"by":"schedule"}';
export const MODERATION_EVIDENCE = '{"by":"moderation"}';
