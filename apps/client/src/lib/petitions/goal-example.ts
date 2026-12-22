// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * A sample count fills each goal, holds at its boundary, then uses the next goal's scale. With no goals there is
 * nothing to fill: the frame is done at once, with a count and goal of zero.
 */
export function goalExampleFrame(goals: readonly number[], elapsedMilliseconds: number) {
  const stageDuration = 3000;
  const fillDuration = 2200;
  const stage = Math.min(Math.floor(Math.max(0, elapsedMilliseconds) / stageDuration), goals.length - 1);
  const goal = goals[stage] ?? 0;
  const previous = goals[stage - 1] ?? 0;
  const fraction = Math.min(1, (Math.max(0, elapsedMilliseconds) % stageDuration) / fillDuration);
  const done = elapsedMilliseconds >= goals.length * stageDuration;
  const count = done ? goal : Math.floor(previous + (goal - previous) * fraction);
  return { count, goal, stage, fill: goal ? count / goal : 0, done };
}
