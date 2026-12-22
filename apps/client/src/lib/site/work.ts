// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { loadPageScript } from "./page-script.ts";

type Solver = (challenge: string) => Promise<number>;
declare global {
  interface Window {
    /** Set by the solver bundle as it runs; shared by every bundle on the page. */
    petitionsSolver?: Solver;
  }
}
/**
 * The answer to a proof of work the site asks for, for the `x-work` header: the challenge and its solution, found by the
 * solver bundle, loaded when first needed from the template every page names.
 */
export async function answerWork(challenge: string): Promise<string> {
  if (!window.petitionsSolver) await loadPageScript("form-work-script");
  return `${challenge}.${await window.petitionsSolver!(challenge)}`;
}
