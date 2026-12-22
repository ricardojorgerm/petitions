// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Request/response messaging with a lazily started classic Web Worker: the page side and the worker side. */

import type { Asset } from "@petitions/rendering";
import { checkedWorker, type CheckedWorker } from "./checked-worker.ts";

/** A request as the page sends it: its id, for matching the answer, and the request itself. */
export interface WorkerRequest<Request> {
  id: number;
  request: Request;
}
/** A worker's answer to one request, the same declaration on both sides: its result, or why it failed. */
export type WorkerReply<Result> = { id: number; ok: true; result: Result } | { id: number; ok: false; error: string };

/**
 * A worker's contract: for each operation, the fields its request carries and what it answers. One map, shared
 * by the page and the worker, so a request's type decides its result type on both sides.
 */
export type OperationMap<O> = { [K in keyof O]: { request: object; result: unknown } };
/** Any request of `O`: `{ type }` plus that operation's fields. */
export type RequestOf<O extends OperationMap<O>> = { [K in keyof O & string]: { type: K } & O[K]["request"] }[keyof O &
  string];
/** One handler per operation, each returning that operation's result. */
export type Handlers<O extends OperationMap<O>> = {
  [K in keyof O & string]: (request: { type: K } & O[K]["request"]) => O[K]["result"] | Promise<O[K]["result"]>;
};

export interface OperationClient<O extends OperationMap<O>> {
  call<K extends keyof O & string>(
    request: { type: K } & O[K]["request"],
    transfer?: Transferable[],
  ): Promise<O[K]["result"]>;
  /** Ends the worker, failing the calls still waiting; the next call starts a fresh one. */
  stop(): void;
}

/**
 * Page side of a worker with an operation contract, each call's result typed by its request. It starts the worker
 * `file()` names on first use; `label` names it in errors. A worker that does not start, or crashes, rejects every
 * pending request.
 */
export function operationWorker<O extends OperationMap<O>>(
  file: () => Asset | null | undefined,
  label: string,
): OperationClient<O> {
  let worker: CheckedWorker | undefined;
  let nextId = 1;
  const pending = new Map<number, { resolve(result: unknown): void; reject(error: Error): void }>();
  const stop = () => {
    for (const entry of pending.values()) entry.reject(new Error(`${label}: worker stopped`));
    pending.clear();
    worker?.end();
    worker = undefined;
  };
  const answer = (reply: WorkerReply<unknown>) => {
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    if (reply.ok) entry.resolve(reply.result);
    else entry.reject(new Error(reply.error));
  };
  return {
    // Every failure is this call's rejection, never a throw. A request that cannot be sent fails alone: the worker
    // and the other requests it is answering go on.
    call: <K extends keyof O & string>(request: { type: K } & O[K]["request"], transfer?: Transferable[]) =>
      new Promise<O[K]["result"]>((resolve, reject) => {
        worker ??= checkedWorker(file(), answer, stop);
        const id = nextId++;
        // The one trusted step: the worker answers with `handlers[request.type]` (serveOperations), whose result type
        // the compiler checked against the same contract.
        pending.set(id, { resolve: resolve as (result: unknown) => void, reject });
        worker.send({ id, request } satisfies WorkerRequest<RequestOf<O>>, transfer).catch((error: Error) => {
          pending.delete(id);
          reject(error);
        });
      }),
    stop,
  };
}

/**
 * Worker side of an operation contract: answers each `{ id, request }` message with its handler, handing over
 * what `transfer` names in the answer.
 */
export function serveOperations<O extends OperationMap<O>>(
  handlers: Handlers<O>,
  transfer?: (result: unknown) => Transferable[],
): void {
  const scope = self as unknown as {
    onmessage: ((event: MessageEvent<WorkerRequest<RequestOf<O>>>) => void) | null;
    postMessage(message: WorkerReply<unknown>, transfer?: Transferable[]): void;
  };
  scope.onmessage = async (event) => {
    const { id, request } = event.data;
    const handler = handlers[request.type as keyof O & string] as (request: RequestOf<O>) => unknown;
    try {
      const result = await handler(request);
      scope.postMessage({ id, ok: true, result }, transfer?.(result));
    } catch (error) {
      scope.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/** For `serveOperations`: an answer that is a byte array (a PDF, say) is handed over, not copied. */
export const transferBytes = (result: unknown): Transferable[] => (result instanceof Uint8Array ? [result.buffer] : []);
