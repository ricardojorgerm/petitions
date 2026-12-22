// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Jobs for off-thread.test.ts: one that answers, one that takes a while, and each way a job can go wrong. */
import { setTimeout as sleep } from "node:timers/promises";
import { serveJobs } from "../src/off-thread.ts";

const jobs = {
  double: (value: number) => value * 2,
  async after(milliseconds: number) {
    await sleep(milliseconds);
    return milliseconds;
  },
  refuse(message: string): never {
    throw new RangeError(message);
  },
  /** Holds its thread for good. */
  stick(): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
  /** Throws outside the job, which ends the thread. */
  crash(): Promise<void> {
    setImmediate(() => {
      throw new Error("crashed outside the job");
    });
    return new Promise(() => undefined);
  },
  exit: (): never => process.exit(0),
};

export type TestJobs = typeof jobs;

serveJobs(jobs);
