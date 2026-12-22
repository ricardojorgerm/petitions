// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

const loads: Record<string, Promise<void> | undefined> = {};
/** A script that does not load reads as a request that got no answer (errorMessage's "network"). */
const notLoaded = () => Object.assign(new Error(), { code: "network" });

/**
 * Runs an optional script a page loads only when needed, named by a template the server rendered with the build
 * manifest's integrity hash, once. A failed load is tried once more, then fails as a network error, and the next call
 * tries again.
 */
export function loadPageScript(id: string): Promise<void> {
  const known = loads[id];
  if (known) return known;
  const asset = document.getElementById(id);
  const loading = asset?.dataset["src"] ? inject(asset).catch(() => inject(asset)) : Promise.reject(notLoaded());
  loads[id] = loading;
  // Also what keeps a caller that does not wait from leaving the failure unhandled.
  loading.catch(() => {
    loads[id] = undefined;
  });
  return loading;
}

function inject(asset: HTMLElement): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = asset.dataset["src"]!;
    script.integrity = asset.dataset["integrity"]!;
    script.onload = () => {
      asset.remove();
      resolve();
    };
    script.onerror = () => {
      // The next try asks at another address, past any copy the browser kept of a failed answer.
      asset.dataset["src"] += "?";
      script.remove();
      reject(notLoaded());
    };
    document.head.append(script);
  });
}
