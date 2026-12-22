// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Help for people new to passkeys, right under the error a passkey problem shows: a fold with a few drawn steps. A
 * repeated problem opens it at once. The fold follows the error and is not inside it: an alert is read again by a
 * screen reader whenever anything in it changes.
 */
import { onStatusShown, type StatusKind } from "../site/dom.ts";
import { startStepper } from "../site/stepper.ts";

/** The messages that are passkey problems: only these get the help, not every error. */
const problems = new Set<string>();
/** The passkey problem the page showed last, until something else (a success) follows it. */
let previous: string | undefined;
/** The fold under each status region that has one. */
const folds = new WeakMap<HTMLElement, HTMLElement>();

/** Marks a message as a passkey problem; the help is hooked into the page's status messages with the first. */
export function markPasskeyProblem(message: string): void {
  if (problems.size === 0) onStatusShown(addHelp);
  problems.add(message);
}

function addHelp(region: HTMLElement, message: string, kind: StatusKind): void {
  folds.get(region)?.remove();
  if (kind === "ok") previous = undefined;
  const template = document.getElementById("passkey-help");
  if (kind !== "error" || !problems.has(message) || !(template instanceof HTMLTemplateElement)) return;
  const fold = document.createElement("details");
  fold.className = "error-help";
  fold.append(template.content.cloneNode(true));
  startStepper(fold.querySelector<HTMLElement>(".help-steps")!);
  fold.open = previous === message;
  previous = message;
  region.after(fold);
  folds.set(region, fold);
}
