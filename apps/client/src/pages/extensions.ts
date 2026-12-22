// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Loads the deployment modules' own code, which only a signed-in answer names (docs/plugin-guide.md). */

interface PageExtension {
  script?: Record<"src" | "integrity", string>;
  style?: Record<"href" | "integrity", string>;
}
/** Settles when every module has run or failed, for a page part that must find them listening. */
window.petitionsExtensions = fetch("/api/account/extensions")
  .then((answer) => (answer.ok ? (answer.json() as Promise<PageExtension[]>) : []))
  .then((extensions) =>
    Promise.all(
      extensions.map(({ script, style }) => {
        if (style) document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", ...style }));
        if (!script) return;
        const code = Object.assign(document.createElement("script"), { type: "module", ...script });
        document.head.append(code);
        return new Promise((settle) => (code.onload = code.onerror = settle));
      }),
    ),
  )
  .catch(() => undefined);

declare global {
  interface Window {
    petitionsExtensions?: Promise<unknown>;
  }
}
