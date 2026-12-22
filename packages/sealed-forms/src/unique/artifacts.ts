// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Where the self-hosted Semaphore proving artifacts (wasm and zkey) are on disk, from the pinned
 * @zk-kit/semaphore-artifacts.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ProofArtifacts } from "./proof.ts";

export function semaphoreArtifactPaths(treeDepth: number): ProofArtifacts {
  const require = createRequire(import.meta.url);
  const directory = dirname(require.resolve("@zk-kit/semaphore-artifacts/package.json"));
  return {
    wasm: join(directory, `semaphore-${treeDepth}.wasm`),
    zkey: join(directory, `semaphore-${treeDepth}.zkey`),
  };
}
