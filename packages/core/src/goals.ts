// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signature goals beside the count. Published goals can be unsorted or
 * repeated (the editor never required otherwise), so they are ordered and
 * de-duplicated for display without touching the stored document.
 */

/** At most ten goals, each a whole number of signatures from 1 to 10 million (schemas.ts checks the same). */
export const MAX_GOALS = 10;
export const MAX_GOAL = 10_000_000;

/** The goals as the author types them, separated by commas ("100, 500"); a blank text has none. */
export function parseGoals(text: string): number[] {
  return text.trim() ? text.split(",").map((part) => Number(part.trim())) : [];
}

/** Whether goals can be published: within the bounds above, and no goal twice. */
export function validGoals(goals: readonly number[]): boolean {
  return (
    goals.length <= MAX_GOALS &&
    goals.every((goal) => Number.isInteger(goal) && goal >= 1 && goal <= MAX_GOAL) &&
    new Set(goals).size === goals.length
  );
}

export interface GoalProgress {
  /** The smallest goal not yet met, or undefined when every goal is met (or there are none). */
  next: number | undefined;
  /** Goals already met, ascending. A goal equal to the received count is met. */
  previous: number[];
  /** Goals after `next`, ascending. */
  upcoming: number[];
}

export function goals(milestones: readonly number[], received: number): GoalProgress {
  const sorted = [...new Set(milestones.filter((goal) => Number.isSafeInteger(goal) && goal > 0))].sort(
    (left, right) => left - right,
  );
  const previous = sorted.filter((goal) => goal <= received);
  const [next, ...upcoming] = sorted.filter((goal) => goal > received);
  return { next, previous, upcoming };
}
