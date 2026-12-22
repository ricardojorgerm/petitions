// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Saving a file as a page makes it, piece by piece: streamed to the file through the download worker
 * (workers/download-worker.ts), or, where the browser cannot run it, held and saved at the end.
 */
import { CodedError } from "../site/coded-error.ts";
import { downloadBlob } from "../site/dom.ts";
import { loadedPageData } from "../site/page.ts";

/** The download worker once it runs; none where the browser cannot run it (some private windows). */
async function downloadWorker(): Promise<ServiceWorker | undefined> {
  const file = loadedPageData()?.downloadWorker;
  if (!file || !("serviceWorker" in navigator)) return undefined;
  const registration = await navigator.serviceWorker.register(`/static/build/${file}`);
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  while (worker && worker.state !== "activated" && worker.state !== "redundant")
    await new Promise((changed) => worker.addEventListener("statechange", changed, { once: true }));
  return worker?.state === "activated" ? worker : undefined;
}

/** The worker receives the stream before the browser visits its one-use download address. */
function streamed(worker: ServiceWorker, name: string, cancel: AbortController) {
  const id = crypto.randomUUID();
  const { port1, port2 } = new MessageChannel();
  const { readable, writable } = new TransformStream<Uint8Array>();
  try {
    worker.postMessage({ id, readable }, [readable, port2]);
  } catch {
    // Browsers without transferable streams can still save the file at the end.
    port1.close();
    port2.close();
    return undefined;
  }
  port1.onmessage = () => {
    port1.close();
    if (!cancel.signal.aborted) location.assign(`/static/build/download/${id}/${encodeURIComponent(name)}`);
  };
  const writer = writable.getWriter();
  const abort = () => void writer.abort(cancel.signal.reason).catch(() => undefined);
  cancel.signal.addEventListener("abort", abort, { once: true });
  void writer.closed.catch(() => cancel.abort()).then(() => cancel.signal.removeEventListener("abort", abort));
  return writer;
}

/** Saves a PDF as the source produces it. Cancelling the browser's download aborts the source too. */
export async function savePdf(
  name: string,
  source: (signal: AbortSignal) => AsyncIterable<Uint8Array>,
  cancel = new AbortController(),
): Promise<void> {
  const worker = await downloadWorker().catch(() => undefined);
  const { signal } = cancel;
  signal.throwIfAborted();
  const writer = worker && streamed(worker, name, cancel);
  const held: Uint8Array<ArrayBuffer>[] = [];
  try {
    for await (const piece of source(signal)) {
      signal.throwIfAborted();
      if (writer) await writer.write(piece);
      else held.push(piece as Uint8Array<ArrayBuffer>);
    }
    signal.throwIfAborted();
    if (writer) await writer.close();
    else downloadBlob(new Blob(held, { type: "application/pdf" }), name);
  } catch (error) {
    // Prefer the cancellation when it caused a pending write to fail.
    const failure: unknown = signal.aborted ? signal.reason : error;
    void writer?.abort(failure).catch(() => undefined);
    throw failure instanceof RangeError ? new CodedError("list-memory") : failure;
  }
}
