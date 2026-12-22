// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

const answers = new Map<string, Promise<boolean>>();

/** Whether the engine runs `probe` (a fresh key and one operation), asked once per `feature`, before any record depends on it. */
export function engineHas(feature: string, probe: () => Promise<unknown>): Promise<boolean> {
  let answer = answers.get(feature);
  if (!answer)
    answers.set(
      feature,
      (answer = probe().then(
        () => true,
        () => false,
      )),
    );
  return answer;
}
