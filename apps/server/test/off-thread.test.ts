// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterEach, describe, expect, it } from "vitest";
import { offThread, OffThreadBusy } from "../src/off-thread.ts";
import { createSubApp } from "../src/sub-apps/shared.ts";
import type { TestJobs } from "./off-thread-jobs.ts";

const DEADLINE = 10_000;

describe("jobs on the worker thread", () => {
  const work = offThread<TestJobs>(new URL("./off-thread-jobs.ts", import.meta.url), 2);
  afterEach(() => work.close());

  it("answers each job with its result, one at a time in the order asked", async () => {
    const finished: number[] = [];
    const ask = (job: Promise<number>) => job.then((value) => finished.push(value));
    await Promise.all([
      ask(work.run("after", 100, DEADLINE)),
      ask(work.run("double", 4, DEADLINE)),
      ask(work.run("double", 1, DEADLINE)),
    ]);
    expect(finished).toEqual([100, 8, 2]);
  });

  it("fails a job that throws with the same kind of error and message, and runs the next", async () => {
    const refused = await work.run("refuse", "too large", DEADLINE).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RangeError);
    expect(refused).toHaveProperty("message", "too large");
    expect(await work.run("double", 3, DEADLINE)).toBe(6);
  });

  it("refuses a job at once when as many as it allows are waiting, and still finishes those it took", async () => {
    const taken = [work.run("after", 200, DEADLINE), work.run("double", 1, DEADLINE), work.run("double", 2, DEADLINE)];
    await expect(work.run("double", 3, DEADLINE)).rejects.toBeInstanceOf(OffThreadBusy);
    expect(await Promise.all(taken)).toEqual([200, 2, 4]);
    expect(await work.run("double", 3, DEADLINE)).toBe(6);
  });

  it("fails a job still running at its deadline, and runs the job waiting behind it", async () => {
    const stuck = work.run("stick", undefined, 150);
    const behind = work.run("double", 5, DEADLINE);
    await expect(stuck).rejects.toThrow("the job stick passed its deadline");
    expect(await behind).toBe(10);
  });

  it("fails the job of a thread that crashes or exits, and runs the job waiting behind it", async () => {
    const crashed = work.run("crash", undefined, DEADLINE);
    const exited = work.run("exit", undefined, DEADLINE);
    const behind = work.run("double", 6, DEADLINE);
    await expect(crashed).rejects.toThrow("crashed outside the job");
    await expect(exited).rejects.toThrow("the worker thread ended");
    expect(await behind).toBe(12);
  });

  it("fails the job running and the jobs waiting when closed, and runs a job asked afterwards", async () => {
    const asked = [work.run("stick", undefined, DEADLINE), work.run("double", 1, DEADLINE)];
    const outcomes = Promise.allSettled(asked);
    await work.close();
    expect((await outcomes).map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    expect(await work.run("double", 7, DEADLINE)).toBe(14);
  });

  it("is answered busy by a route whose job was refused", async () => {
    const app = createSubApp(() => undefined);
    app.use("*", async (c, next) => {
      c.set("t", { locale: "en", t: (key: string) => key } as never);
      await next();
    });
    app.get("/api/work", () => {
      throw new OffThreadBusy();
    });
    const response = await app.request("/api/work");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "busy" });
  });
});
