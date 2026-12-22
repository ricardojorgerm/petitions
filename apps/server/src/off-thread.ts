// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Named jobs run on one other thread, one at a time, so long work does not hold the thread that answers requests.
 * `offThread` is the asking side and `serveJobs` the thread's. A job's input and result are copied between the
 * threads; an error a job throws arrives as the same standard error, so a refusal travels as a returned value.
 */
import { parentPort, Worker } from "node:worker_threads";

/** Too many jobs are waiting for the thread: the route answers busy. */
export class OffThreadBusy extends Error {}

type Job = (input: never) => unknown;
type Request = { name: string; input: unknown };
type Outcome = { value: unknown } | { error: unknown };

interface Asked {
  request: Request;
  deadlineMilliseconds: number;
  settle(outcome: Outcome): void;
}

export interface OffThread<Jobs extends Record<string, Job>> {
  /**
   * The job's result. Rejects with `OffThreadBusy`, at once, when `maxWaiting` jobs already wait, and with the
   * job's own error when it throws. A job still running `deadlineMilliseconds` after it started fails, as does
   * one whose thread ended; the thread is replaced and the jobs waiting behind it run.
   */
  run<Name extends keyof Jobs & string>(
    name: Name,
    input: Parameters<Jobs[Name]>[0],
    deadlineMilliseconds: number,
  ): Promise<Awaited<ReturnType<Jobs[Name]>>>;
  /** Ends the thread: the job running and the jobs waiting fail. A later job starts a new thread. */
  close(): Promise<void>;
}

/** The jobs of `file`, a module that calls `serveJobs`; its thread starts with the first job. */
export function offThread<Jobs extends Record<string, Job>>(file: URL, maxWaiting: number): OffThread<Jobs> {
  let thread: Worker | undefined;
  let running: Asked | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const waiting: Asked[] = [];

  function finish(outcome: Outcome): void {
    clearTimeout(deadline);
    const finished = running;
    running = undefined;
    finished?.settle(outcome);
    startNext();
  }

  /** Ends `ended` if it is still the thread in use: its job fails with `error`, and the next job gets a new thread. */
  function retire(ended: Worker, error: Error): void {
    if (thread !== ended) return;
    thread = undefined;
    void ended.terminate();
    finish({ error });
  }

  function startThread(): Worker {
    const started = new Worker(file);
    started.on("message", (outcome: Outcome) => {
      // A thread retired at its deadline may still deliver the result it was late with.
      if (thread === started) finish(outcome);
    });
    started.on("error", (error) => retire(started, error));
    started.on("exit", () => retire(started, new Error("the worker thread ended")));
    return started;
  }

  function startNext(): void {
    running = waiting.shift();
    if (!running) return;
    const current = (thread ??= startThread());
    deadline = setTimeout(
      () => retire(current, new Error(`the job ${running?.request.name} passed its deadline`)),
      running.deadlineMilliseconds,
    );
    try {
      current.postMessage(running.request);
    } catch (error) {
      // An input that cannot be copied fails its own job only.
      finish({ error });
    }
  }

  return {
    run(name, input, deadlineMilliseconds) {
      if (running && waiting.length >= maxWaiting) return Promise.reject(new OffThreadBusy());
      return new Promise((resolve, reject) => {
        waiting.push({
          request: { name, input },
          deadlineMilliseconds,
          settle: (outcome) => ("error" in outcome ? reject(outcome.error) : resolve(outcome.value as never)),
        });
        if (!running) startNext();
      });
    },
    async close() {
      const stopped = new Error("off-thread work stopped");
      for (const asked of waiting.splice(0)) asked.settle({ error: stopped });
      const ended = thread;
      if (!ended) return;
      retire(ended, stopped);
      await ended.terminate();
    },
  };
}

/** The thread's side: answers each job asked of it by name. Called once by the module `offThread` was given. */
export function serveJobs(jobs: Record<string, Job>): void {
  const port = parentPort!;
  port.on("message", async ({ name, input }: Request) => {
    let outcome: Outcome;
    try {
      outcome = { value: await jobs[name]!(input as never) };
    } catch (error) {
      outcome = { error };
    }
    port.postMessage(outcome);
  });
}
