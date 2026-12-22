// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/** Offline writing caches the generic editor shell and public assets only.
 * Drafts stay encrypted in IndexedDB. API responses are never cached. */
const scope = self as unknown as ServiceWorkerGlobalScope;
const cacheName = `petitions-editor-${new URL(scope.location.href).pathname}`;
/** The shell is kept per language its address asks for (`?lang`); any other file by its own address. */
const cacheKey = (url: URL) => {
  if (url.pathname !== "/criar") return url.href;
  const lang = url.searchParams.get("lang");
  return lang ? `/criar?lang=${lang}` : "/criar";
};
const cached = (url: URL) =>
  url.origin === scope.location.origin && (url.pathname === "/criar" || url.pathname.startsWith("/static/"));
scope.addEventListener("install", (event) => event.waitUntil(scope.skipWaiting()));
scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
scope.addEventListener("message", (event) => {
  const urls: unknown = event.data;
  if (!Array.isArray(urls)) return;
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      for (const input of urls as string[]) {
        const url = new URL(input, scope.location.origin);
        if (!cached(url)) continue;
        // Each file on its own: one that cannot be fetched leaves the others cached.
        const response = await fetch(url.href, { credentials: "same-origin" }).catch(() => undefined);
        if (response?.ok) await cache.put(cacheKey(url), response);
      }
      // Retain one prior shell while another tab may still run the prior build.
      const older = (await caches.keys()).filter((key) => key.startsWith("petitions-editor-") && key !== cacheName);
      for (const key of older.slice(0, -1)) await caches.delete(key);
    })(),
  );
});
scope.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || !cached(url)) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(cacheName);
      try {
        const response = await fetch(event.request);
        if (response.ok) await cache.put(cacheKey(url), response.clone());
        return response;
      } catch (error) {
        // This build's copy first, then the one the prior build kept.
        const stored = (await cache.match(cacheKey(url))) ?? (await caches.match(cacheKey(url)));
        if (stored) return stored;
        throw error;
      }
    })(),
  );
});
export {};
