// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Bundle isolation: the root, identity and binding entries never pull optional proof or signing libraries into browser bundles. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const packageRoot = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", packageRoot), "utf8")) as {
  exports: Record<string, string>;
};

/** Every input file of a browser bundle of one entry, relative to the repository. */
async function bundleInputs(entry: string): Promise<string[]> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(manifest.exports[entry]!, packageRoot))],
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "browser",
    logLevel: "silent",
  });
  return Object.keys(result.metafile.inputs);
}

describe("bundle isolation across package entries", () => {
  it("keeps the optional parts out of the root entry", async () => {
    const inputs = await bundleInputs(".");
    expect(inputs.filter((input) => /sealed-forms\/src\/(unique|signed)\/|@semaphore-protocol\//.test(input))).toEqual(
      [],
    );
  });
  it("keeps the proof library out of the identity entry", async () => {
    const inputs = await bundleInputs("./unique/identity");
    expect(
      inputs.filter((input) => /@semaphore-protocol\/proof|snarkjs|sealed-forms\/src\/unique\/proof/.test(input)),
    ).toEqual([]);
    expect(inputs.some((input) => /@semaphore-protocol\/identity/.test(input))).toBe(true);
  });
  it("keeps the Semaphore packages out of the binding entry", async () => {
    const inputs = await bundleInputs("./unique/binding");
    expect(inputs.filter((input) => /@semaphore-protocol\/|poseidon-lite/.test(input))).toEqual([]);
  });
});
