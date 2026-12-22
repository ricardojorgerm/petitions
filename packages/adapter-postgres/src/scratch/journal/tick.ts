// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The journal's clock: one write at every whole second of the wall clock, idle or busy, never two at once. */
import { ScratchBusy } from "../layout.ts";

type Waiting<Written> = { record?: Uint8Array; resolve(written: Written): void; reject(error: unknown): void };
/**
 * Writes everything gathered for the whole second `second` (milliseconds since the epoch) and answers where it went;
 * throws if it is not durable.
 */
export type WriteTick<Written> = (second: number, records: Uint8Array[]) => Promise<Written>;

const SECOND_MS = 1000;
const secondAfter = (ms: number) => (Math.floor(ms / SECOND_MS) + 1) * SECOND_MS;

export class SecondTicks<Written> {
  readonly #write: WriteTick<Written>;
  #waiting: Waiting<Written>[] = [];
  #timer: NodeJS.Timeout | undefined;
  #writing: Promise<void> | undefined;
  #failure: Error | undefined;
  #skipped = 0;

  constructor(write: WriteTick<Written>) {
    this.#write = write;
    this.#schedule(secondAfter(Date.now()));
  }

  /** Whole seconds that got no write of their own because the write before ran past them; the next write carried them. */
  get skippedTicks(): number {
    return this.#skipped;
  }

  /** Why the ticks stopped, once they have. */
  get failure(): Error | undefined {
    return this.#failure;
  }

  /**
   * Resolves, with where it went, once a tick's write holding `record` is durable. Rejects, as every later call does,
   * once a write failed.
   */
  append(record: Uint8Array): Promise<Written> {
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => this.#waiting.push({ record, resolve, reject }));
  }

  /** Resolves once a tick that starts after this call is durable, and with it everything appended so far. */
  async settled(): Promise<void> {
    if (this.#failure) throw this.#failure;
    await new Promise((resolve, reject) => this.#waiting.push({ resolve, reject }));
  }

  /** Stops the ticks for good: what waits is refused, and nothing is written again. A failed write is never retried. */
  fail(cause: unknown, reason = "the scratch journal stopped"): void {
    this.#failure ??= new ScratchBusy(reason, { cause });
    clearTimeout(this.#timer);
    for (const waiting of this.#waiting.splice(0)) waiting.reject(this.#failure);
  }

  /** Stops, and resolves once a write in flight has finished: its records are answered, the rest refused. */
  async stop(): Promise<void> {
    this.fail(new Error("the scratch journal was closed"));
    await this.#writing;
  }

  #schedule(second: number): void {
    this.#timer = setTimeout(() => {
      this.#writing = this.#tick(second);
    }, second - Date.now());
  }

  async #tick(second: number): Promise<void> {
    const due = this.#waiting;
    this.#waiting = [];
    const records = due.flatMap((waiting) => (waiting.record ? [waiting.record] : []));
    let written: Written;
    try {
      written = await this.#write(second, records);
    } catch (error) {
      this.fail(error);
      for (const waiting of due) waiting.reject(this.#failure);
      return;
    }
    for (const waiting of due) waiting.resolve(written);
    if (this.#failure) return;
    // A timer may fire a moment early, so the next tick is never this one again.
    const next = Math.max(secondAfter(Date.now()), second + SECOND_MS);
    this.#skipped += (next - second) / SECOND_MS - 1;
    this.#schedule(next);
  }
}
