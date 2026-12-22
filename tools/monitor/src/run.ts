// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What a run of the monitor is told, what it reports and what it keeps for the next run. */

export interface MonitorState {
  transparencyHead: { seq: number; entryHash: string } | null;
  submissionHeads: Record<string, { seq: number; entryHash: string }>;
  /** Heads seen on earlier passing runs (newest last), so a rollback to an older version is caught too. */
  transparencyHistory?: { seq: number; entryHash: string }[];
  /** The retired log the transparency log restarted after, if it did: a later one is a newer log. */
  generation?: number;
  /**
   * When this monitor first saw each served group change not yet logged, by its own clock, and the root it was
   * served with (`group:change`): kept until the log covers the change, whether or not the site still shows it.
   * One the site stops showing and never logs is reported once its time is up, and one served with another root.
   */
  unlogged?: Record<string, { seen: number; root: string }>;
}

export interface MonitorOptions {
  site: string;
  expectedBundles?: Record<string, string>;
  checkIntake?: boolean;
}

export interface Finding {
  check: string;
  ok: boolean;
  /** Passing, but worth a look. */
  warning?: true;
  /** Passing, but to be looked into now: the run exits with its own status. */
  alert?: true;
  detail: string;
}
