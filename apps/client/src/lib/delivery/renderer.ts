// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Client for the render worker, so plaintext never reaches the page. The page asks for the list's pages one at a time,
 * as previews or as the PDF's bytes, so memory stays at one page in the worker. A worker crash rejects every pending
 * call.
 */
import { CodedError } from "../site/coded-error.ts";
import type { Asset } from "@petitions/rendering";
import { checkedWorker, type CheckedWorker } from "../../workers/checked-worker.ts";
import type {
  OpenRequest,
  RenderEnvelope,
  RenderMessage,
  RenderOperations,
  RenderReply,
  LayoutRequest,
} from "../../workers/render-core.ts";

/** How a job the author cancelled ends (`wasCancelled`); a worker that crashed rejects with `renderer-stopped`. */
const cancelledJob = () => new DOMException("cancelled", "AbortError");

type Result = RenderOperations[keyof RenderOperations]["result"];

let worker: CheckedWorker | undefined;
let nextId = 1;
const handlers = new Map<number, { resolve(value: Result): void; reject(error: Error): void }>();
let stopped: (reason: Error) => void = () => {};

/** Called whenever the worker is ended, by a cancel or a crash, with the reason its calls failed: its list is gone. */
export function onRendererStopped(listener: (reason: Error) => void): void {
  stopped = listener;
}

/** Ends the worker, taking its list, and rejects every call still waiting with `reason`. */
function endWorker(reason: Error): void {
  for (const handler of handlers.values()) handler.reject(reason);
  handlers.clear();
  worker?.end();
  worker = undefined;
}

/** Ends the worker unasked, by a cancel that did not stop or a crash, and tells the page its list is gone. */
function stopAll(cancelled: boolean): void {
  const reason = cancelled ? cancelledJob() : new CodedError("renderer-stopped");
  endWorker(reason);
  stopped(reason);
}

function workerFor(file: Asset | null): CheckedWorker {
  if (worker) return worker;
  // Every browser of the floor draws in its workers.
  if (!file || typeof OffscreenCanvas === "undefined") throw new CodedError("browser-too-old");
  return (worker = checkedWorker(
    file,
    (reply: RenderReply) => {
      const handler = handlers.get(reply.id);
      if (!handler) return;
      handlers.delete(reply.id);
      if (reply.kind === "cancelled") handler.reject(cancelledJob());
      else if (reply.kind === "error") handler.reject(new CodedError(reply.code));
      else handler.resolve(reply.result);
    },
    () => stopAll(false),
  ));
}

/** A request whose answer is typed by its operation (see RenderOperations, shared with the worker). */
function requestRenderOperation<K extends keyof RenderOperations>(
  file: Asset | null,
  request: Extract<RenderMessage, { type: K }>,
): Promise<RenderOperations[K]["result"]> {
  // The one trusted step: the worker answers each type with that operation's result.
  return run(file, request) as Promise<RenderOperations[K]["result"]>;
}

async function run(file: Asset | null, request: RenderMessage): Promise<Result> {
  const target = workerFor(file);
  const id = nextId++;
  return new Promise<Result>((resolve, reject) => {
    handlers.set(id, { resolve, reject });
    target.send({ id, ...request } satisfies RenderEnvelope).catch((error: unknown) => {
      handlers.delete(id);
      reject(error);
    });
  });
}

/**
 * Stops the running job. The worker is ended outright if it does not stop within 2 s, taking the open list with it
 * (see `onRendererStopped`); the next call starts a fresh one. The delivery page runs one job (opening or drawing) at
 * a time, so the job running is the one cancelled.
 */
export async function cancelRenderer(): Promise<void> {
  // The calls waiting now are what the cancel is for. If one still waits after 2 s, the worker is ended, and
  // every call waiting on it then fails with it, one started during the wait too: the rows it held are gone.
  const cancelled = [...handlers.keys()];
  const running = worker;
  if (!running || cancelled.length === 0) return;
  running.send({ id: 0, type: "cancel" } satisfies RenderEnvelope).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  if (worker !== running || !cancelled.some((id) => handlers.has(id))) return;
  stopAll(true);
}

export const openInRenderer = (file: Asset | null, request: OpenRequest) => requestRenderOperation(file, request);
export const layoutInRenderer = (file: Asset | null, request: LayoutRequest) => requestRenderOperation(file, request);
/** Page `page` (from 0) of the list last laid out, as a PNG. */
export const previewInRenderer = (file: Asset | null, page: number) =>
  requestRenderOperation(file, { type: "preview", page });
/** Page `page` (from 0) of the list last laid out, as its PDF's next bytes: ask for them in page order. */
export const drawInRenderer = (file: Asset | null, page: number) =>
  requestRenderOperation(file, { type: "draw", page });
/** Closes the open list by ending the worker that holds it; a job still running fails as cancelled. */
export const closeRenderer = () => endWorker(cancelledJob());
