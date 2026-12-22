// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The server's heavy jobs, as its one worker thread runs them (heavy-work.ts asks). */
import { buildGroup } from "@petitions/crypto/semaphore-identity";
import { serveJobs } from "./off-thread.ts";

const jobs = {
  /** A group's whole tree from its leaves, as the text `Group.import` reads. */
  buildTree: (leaves: readonly string[]) => buildGroup(leaves).export(),
};

export type HeavyJobs = typeof jobs;

serveJobs(jobs);
