// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The checkpoint a run leaves for the next one, and how it is merged with one another run kept meanwhile. */
import type { Finding, MonitorState } from "./run.ts";

/**
 * The checkpoint a run leaves for the next: its own when every check passed. A failing run leaves none, so the
 * state already kept stays and the failure repeats until resolved.
 */
export function stateToKeep(result: { findings: Finding[]; state: MonitorState }): MonitorState | undefined {
  return result.findings.every((finding) => finding.ok) ? result.state : undefined;
}

/**
 * What a passing run writes over a checkpoint another run may have kept meanwhile, whichever ended first: the
 * transparency head of the one further on in the log, or on a later log after a restart; each petition's highest
 * head, since a run that read the transparency log earlier may have read a petition's log later; and each
 * unlogged change's earlier first sighting (the next run forgets the ones the log covers by then).
 */
export function mergeCheckpoint(kept: MonitorState | undefined, state: MonitorState): MonitorState {
  if (!kept) return state;
  // A log that restarted after a retired one is further on than any head of the logs it retired.
  const order =
    (kept.generation ?? 0) - (state.generation ?? 0) ||
    (kept.transparencyHead?.seq ?? -1) - (state.transparencyHead?.seq ?? -1);
  const unlogged = { ...kept.unlogged, ...state.unlogged };
  for (const [change, sighting] of Object.entries(kept.unlogged ?? {}))
    if (sighting.seen < unlogged[change]!.seen) unlogged[change] = sighting;
  const submissionHeads = { ...kept.submissionHeads, ...state.submissionHeads };
  for (const [petitionId, head] of Object.entries(kept.submissionHeads))
    if (head.seq > submissionHeads[petitionId]!.seq) submissionHeads[petitionId] = head;
  return { ...(order > 0 ? kept : state), submissionHeads, unlogged };
}
