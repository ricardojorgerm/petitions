// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/** Connects the browser's file download to the page producing it (lib/delivery/saving.ts). */
const scope = self as unknown as ServiceWorkerGlobalScope;
const downloads = new Map<string, ReadableStream<Uint8Array>>();

scope.addEventListener("install", (event) => event.waitUntil(scope.skipWaiting()));
scope.addEventListener("message", (event) => {
  const { id, readable } = event.data as { id: string; readable: ReadableStream<Uint8Array> };
  downloads.set(id, readable);
  // A browser that never fetches the address must release the producer too.
  setTimeout(() => {
    const waiting = downloads.get(id);
    downloads.delete(id);
    void waiting?.cancel().catch(() => undefined);
  }, 30_000);
  event.ports[0]?.postMessage(null);
});
scope.addEventListener("fetch", (event) => {
  const id = /\/download\/([\w-]+)\/[^/]+$/.exec(new URL(event.request.url).pathname)?.[1];
  if (!id) return;
  const stream = downloads.get(id);
  if (!stream) return;
  downloads.delete(id);
  const headers = { "content-type": "application/pdf", "content-disposition": "attachment" };
  event.respondWith(new Response(stream, { headers }));
});
export {};
