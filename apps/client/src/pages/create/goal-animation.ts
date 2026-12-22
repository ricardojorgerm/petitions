// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The goals example on step 2: the goal steps and a short animation of a count reaching them. */
import { validGoals } from "@petitions/core/goals";
import { byId, element, show } from "../../lib/site/dom.ts";
import { goalExampleFrame } from "../../lib/petitions/goal-example.ts";
import { t, editor } from "./context.ts";

let exampleGoals: number[] = [];
let exampleFrame = 0;
let exampleStarted = 0;
let exampleElapsed = 0;
let exampleRunning = false;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
export function renderGoalSteps(goals: number[]): void {
  exampleGoals = validGoals(goals) ? [...goals].sort((a, b) => a - b) : [];
  show(byId("goal-example"), exampleGoals.length > 0);
  byId("goal-steps").replaceChildren(...exampleGoals.map((goal) => element("li", {}, t.number(goal))));
  restartGoalAnimation();
}
function drawGoalExample(): void {
  const sample = goalExampleFrame(exampleGoals, exampleElapsed);
  byId("goal-example-count").textContent = `${t.number(sample.count)} / ${t.number(sample.goal)}`;
  byId("goal-example-fill").style.transform = `scaleX(${sample.fill})`;
  [...byId("goal-steps").children].forEach((node, index) => {
    node.classList.toggle("goal-active", index === sample.stage);
    node.classList.toggle("goal-complete", index < sample.stage);
  });
  if (sample.done) exampleRunning = false;
  byId("goal-example-toggle").textContent = t.t(
    exampleRunning ? "create.goals.pause" : sample.done ? "create.goals.replay" : "create.goals.play",
  );
}
function tickGoalExample(now: number): void {
  exampleElapsed = now - exampleStarted;
  drawGoalExample();
  if (exampleRunning) exampleFrame = requestAnimationFrame(tickGoalExample);
}
export function stopGoalAnimation(): void {
  cancelAnimationFrame(exampleFrame);
  exampleRunning = false;
}
export function restartGoalAnimation(): void {
  stopGoalAnimation();
  exampleElapsed = 0;
  exampleRunning = exampleGoals.length > 0 && editor.step === 2 && !reducedMotion.matches;
  exampleStarted = performance.now();
  drawGoalExample();
  if (exampleRunning) exampleFrame = requestAnimationFrame(tickGoalExample);
}

/** The example's play button, and a change of the reduced-motion setting. */
export function wireGoalAnimation(): void {
  byId("goal-example-toggle").addEventListener("click", () => {
    if (exampleRunning) stopGoalAnimation();
    else {
      if (goalExampleFrame(exampleGoals, exampleElapsed).done) exampleElapsed = 0;
      exampleStarted = performance.now() - exampleElapsed;
      exampleRunning = true;
      exampleFrame = requestAnimationFrame(tickGoalExample);
    }
    drawGoalExample();
  });
  reducedMotion.addEventListener("change", restartGoalAnimation);
}
