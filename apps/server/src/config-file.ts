// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Resolve operator configuration relative to the repository, including paths with spaces. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function configFileUrl(environment: NodeJS.ProcessEnv, root = new URL("../../../", import.meta.url)): URL {
  const path =
    environment["CONFIG"] ??
    (existsSync(new URL("config/site.ts", root)) ? "config/site.ts" : "config/site.example.ts");
  return pathToFileURL(resolve(fileURLToPath(root), path));
}
