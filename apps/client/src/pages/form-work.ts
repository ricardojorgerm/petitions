// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { solveWork } from "@petitions/crypto/work";

/** Solves each plain form's proof of work, then enables its buttons. */
for (const challenge of document.querySelectorAll<HTMLInputElement>('input[name="work"]')) {
  const form = challenge.form;
  void solveWork(challenge.value).then((counter) => {
    (form?.elements.namedItem("counter") as HTMLInputElement).value = String(counter);
    for (const button of form?.querySelectorAll("button") ?? []) button.disabled = false;
  });
}
// The solver of a page whose API request asks for a proof of work, which loads this bundle then (`answerWork`).
window.petitionsSolver = solveWork;
