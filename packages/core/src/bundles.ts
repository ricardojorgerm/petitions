// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The browser bundles the build makes (apps/server/src/build/build.ts): each page script, with what a page that
 * loads it carries too, and the workers. The layout reads a page's capabilities here, and the monitor which bundles
 * a site must serve.
 */
type Capabilities = {
  /** The optional scripts it may load, each named by a template the layout writes (lib/site/page-script.ts). */
  loads?: readonly string[];
  /** Can meet a passkey problem, and so carries the help that opens under it. */
  passkeyHelp?: true;
};

export const PAGE_SCRIPTS = {
  help: {},
  // The pages that sweep device storage load the shared sweep after their own script (pages/device-privacy.ts).
  sign: { loads: ["device-privacy", "share-tools"], passkeyHelp: true },
  withdraw: { loads: ["device-privacy"], passkeyHelp: true },
  report: { loads: ["device-privacy"], passkeyHelp: true },
  confirm: { loads: ["device-privacy", "share-tools", "guest-adopt"], passkeyHelp: true },
  create: { loads: ["device-privacy", "extensions"], passkeyHelp: true },
  // Runs its own sweep.
  account: { loads: ["admin", "extensions"], passkeyHelp: true },
  delivery: { loads: ["shared-list"], passkeyHelp: true },
  manage: { passkeyHelp: true },
  share: { loads: ["share-tools", "author-tools", "extensions"] },
  "share-tools": {},
  "author-tools": {},
  admin: {},
  "area-picker": {},
  "address-block": {},
  "guest-adopt": {},
  "shared-list": {},
  "received-list": {},
  "device-privacy": {},
  "form-work": {},
  extensions: {},
  tour: {},
} as const satisfies Record<string, Capabilities>;

export type PageScript = keyof typeof PAGE_SCRIPTS;

export const pageCapabilities = (script: PageScript | undefined): Capabilities => (script ? PAGE_SCRIPTS[script] : {});

export const WORKERS = {
  "editor-offline": "workers/editor-offline.ts",
  "prover-worker": "workers/prover-worker.ts",
  "render-worker": "workers/render-worker.ts",
  "share-pdf-worker": "workers/share-pdf-worker.ts",
  "signing-worker": "workers/signing-worker.ts",
  "layered-keys-worker": "workers/layered-keys-worker.ts",
  "download-worker": "workers/download-worker.ts",
} as const;

/** Every entry of the build's manifest: the bundles above, and the files the build adds beside them. */
export const BUNDLE_NAMES: readonly string[] = [
  ...Object.keys(PAGE_SCRIPTS),
  ...Object.keys(WORKERS),
  "ml-dsa-verify",
  "theme",
  "style",
  "semaphore-wasm",
  "semaphore-zkey",
];
