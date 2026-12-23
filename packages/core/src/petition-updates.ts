// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Lightweight public statement model shared by server and browser, separate from the signed petition. */
import { isObject } from "@petitions/crypto";
import { parseChangeObject } from "./change-content.ts";

export interface PetitionUpdate {
  type: "progress" | "response" | "outcome";
  title: string;
  body: string;
  outcome: "won" | "partial" | "not-adopted" | null;
  evidenceUrl: string;
}
export type UpdateAction = { kind: "publish-update"; update: PetitionUpdate } | { kind: "remove-update"; seq: number };
export interface PublicUpdate extends PetitionUpdate {
  seq: number;
  day: string;
}
/** The most characters each part of an update may have. */
export const UPDATE_LIMITS = { title: 120, body: 2_000, evidenceUrl: 1_000 } as const;
const text = (value: unknown, max: number) =>
  typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value;
/** One of `allowed`, checked on the value itself (never its string conversion: ["won"] is not "won"). */
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): value is T =>
  typeof value === "string" && (allowed as readonly string[]).includes(value);
export function isPetitionUpdate(value: unknown): value is PetitionUpdate {
  if (
    !isObject(value) ||
    Object.keys(value).length !== 5 ||
    !oneOf(value["type"], ["progress", "response", "outcome"] as const) ||
    !text(value["title"], UPDATE_LIMITS.title) ||
    !text(value["body"], UPDATE_LIMITS.body)
  )
    return false;
  if (
    value["type"] === "outcome"
      ? !oneOf(value["outcome"], ["won", "partial", "not-adopted"] as const)
      : value["outcome"] !== null
  )
    return false;
  const link = value["evidenceUrl"];
  if (typeof link !== "string" || link.length > UPDATE_LIMITS.evidenceUrl || link.trim() !== link) return false;
  if (!link) return true;
  try {
    const url = new URL(link);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}
export function isUpdateAction(value: unknown): value is UpdateAction {
  if (!isObject(value) || Object.keys(value).length !== 2) return false;
  return value["kind"] === "publish-update"
    ? isPetitionUpdate(value["update"])
    : value["kind"] === "remove-update" && Number.isSafeInteger(value["seq"]) && Number(value["seq"]) > 0;
}
export function publicUpdates(
  rows: readonly { seq: number; day: string; kind: string; content: string }[],
): PublicUpdate[] {
  return rows
    .flatMap((row) => {
      if (row.kind !== "petition-update") return [];
      const parsed = parseChangeObject(row.content);
      return isPetitionUpdate(parsed) ? [{ ...parsed, seq: row.seq, day: row.day }] : [];
    })
    .sort((a, b) => b.seq - a.seq);
}
