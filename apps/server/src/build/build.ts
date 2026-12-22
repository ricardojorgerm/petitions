// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Client build: one self-contained IIFE bundle per interactive page and each classic worker, content-hashed,
 * with a manifest of SRI hashes. Reproducible: no timestamps, sorted inputs, fixed esbuild options.
 */
import { build, type BuildOptions, type Plugin } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync } from "node:zlib";
import { parseSiteConfig } from "@petitions/core";
import { semaphoreArtifactPaths } from "@petitions/crypto/artifacts";
import { sriHash } from "./sri.ts";
import { configFileUrl } from "../config-file.ts";
import { minifyCss } from "./minify-css.ts";
import { writeBrandIcons } from "./brand-icons.ts";
import { readBrandFiles } from "../brand-files.ts";
import { replaceWhenBuilt } from "./output.ts";
import { PAGE_SCRIPTS, WORKERS } from "@petitions/core/bundles";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const output = fileURLToPath(new URL("../../static/build/", import.meta.url));
const semaphoreOutput = fileURLToPath(new URL("../../static/semaphore/", import.meta.url));
const client = join(root, "apps/client/src");
const config = parseSiteConfig((await import(configFileUrl(process.env).href)).default);
// Checked before building: a logo or font that cannot be used stops the build, naming the setting.
const brand = readBrandFiles(config.site, join(root, "config"));
const region = config.site.region;
if (process.env["REGION"] && process.env["REGION"] !== region)
  throw new Error("REGION must match site.region in CONFIG");
const configuredDepth = config.treeDepth;
const treeDepth = Number(process.env["TREE_DEPTH"] ?? configuredDepth);
const artifactPaths = semaphoreArtifactPaths(treeDepth);
const SEMAPHORE_ARTIFACTS = ["wasm", "zkey"] as const;
type SemaphoreArtifact = (typeof SEMAPHORE_ARTIFACTS)[number];
const artifactIntegrity: Record<SemaphoreArtifact, string> = {
  wasm: sriHash(readFileSync(artifactPaths.wasm)),
  zkey: sriHash(readFileSync(artifactPaths.zkey)),
};
/** A file name's content suffix: the SRI digest, without its `sha384-` prefix, in base64url. */
const integritySuffix = (integrity: string) =>
  integrity.slice("sha384-".length).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const artifactFile = (extension: SemaphoreArtifact) =>
  `semaphore-${treeDepth}-${integritySuffix(artifactIntegrity[extension])}.${extension}`;

/** hpke-js reaches for Node's `crypto` only where WebCrypto is missing; every browser has it, so it stays unbundled. */
const hpkeNodeCryptoPlugin: Plugin = {
  name: "hpke-node-crypto",
  setup(builder) {
    builder.onResolve({ filter: /^crypto$/ }, (args) =>
      args.importer.includes("@hpke") ? { path: "crypto", external: true } : undefined,
    );
  },
};

/** A compressed copy beside the file, which the server sends as it is. */
const compress = (file: string) => writeFileSync(`${file}.br`, brotliCompressSync(readFileSync(file)));

// Before the new manifest, which names these files, replaces the old one.
mkdirSync(semaphoreOutput, { recursive: true });
for (const extension of SEMAPHORE_ARTIFACTS) {
  const file = join(semaphoreOutput, artifactFile(extension));
  copyFileSync(artifactPaths[extension], file);
  compress(file);
}

const entries: Record<string, { file: string; integrity: string }> = {};
// Into a new directory, which replaces the old output only once everything is written (output.ts).
await replaceWhenBuilt(output, async (directory) => {
  const areaDirectory = join(root, "regions", region, "data", "areas");
  if (existsSync(areaDirectory)) {
    mkdirSync(join(directory, "areas"));
    for (const name of readdirSync(areaDirectory).filter((file) => /^[a-z0-9-]+\.json$/.test(file)))
      copyFileSync(join(areaDirectory, name), join(directory, "areas", name));
  }

  const entryPoints = Object.fromEntries([
    ...Object.keys(PAGE_SCRIPTS).map((page) => [page, join(client, `pages/${page}.ts`)] as const),
    ...Object.entries(WORKERS).map(([name, file]) => [name, join(client, file)] as const),
  ]);

  const options = {
    outdir: directory,
    absWorkingDir: root,
    entryNames: "[name]-[hash]",
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    sourcemap: false,
    legalComments: "external",
    metafile: true,
    treeShaking: true,
    plugins: [hpkeNodeCryptoPlugin],
    alias: {
      // The browser's region pack (apps/client/src/region.ts) is the configured region's.
      "#region": join(root, "regions", region, "src", "browser.ts"),
      // The ML-DSA passkey verifier, which no browser has built in: fetched by the worker that needs it, on first use.
      "#ml-dsa-verifier": join(client, "workers/ml-dsa-verifier.ts"),
    },
    define: {
      "process.env.NODE_ENV": '"production"',
      global: "globalThis",
      __PROVER_ARTIFACTS__: JSON.stringify(artifactIntegrity),
    },
    logLevel: "warning",
  } satisfies BuildOptions;
  // First, so the workers that start it carry its file name and hash.
  const mlDsa = await build({ ...options, entryPoints: { "ml-dsa-verify": join(client, "workers/ml-dsa-verify.ts") } });
  const mlDsaFile = basename(Object.keys(mlDsa.metafile.outputs).find((file) => file.endsWith(".js"))!);
  entries["ml-dsa-verify"] = { file: mlDsaFile, integrity: sriHash(readFileSync(join(directory, mlDsaFile))) };

  const result = await build({
    ...options,
    entryPoints,
    define: { ...options.define, __ML_DSA_VERIFIER__: JSON.stringify(entries["ml-dsa-verify"]) },
  });

  // esbuild names an output's entry point by its path from the working directory.
  const entryNames = new Map(Object.entries(entryPoints).map(([name, path]) => [relative(root, path), name]));
  for (const [file, meta] of Object.entries(result.metafile.outputs).sort()) {
    if (!meta.entryPoint || !file.endsWith(".js")) continue;
    entries[entryNames.get(meta.entryPoint)!] = {
      file: basename(file),
      integrity: sriHash(readFileSync(join(directory, basename(file)))),
    };
  }
  for (const extension of SEMAPHORE_ARTIFACTS)
    entries[`semaphore-${extension}`] = {
      file: `../semaphore/${artifactFile(extension)}`,
      integrity: artifactIntegrity[extension],
    };
  const theme = readFileSync(join(root, "apps/server/static/theme.js"));
  const themeIntegrity = sriHash(theme);
  const themeFile = `theme-${integritySuffix(themeIntegrity)}.js`;
  writeFileSync(join(directory, themeFile), theme);
  entries["theme"] = { file: themeFile, integrity: themeIntegrity };
  // The stylesheet as the server sends it, so its size budget measures what visitors download; listed under the
  // address pages load it from, so a monitor compares it with a published build too.
  const style = minifyCss(readFileSync(join(root, "apps/server/static/style.css"), "utf8"));
  entries["style"] = { file: "../style.css", integrity: sriHash(style) };
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ entries }, null, 2) + "\n");
  writeFileSync(join(directory, "style.css"), style);
  for (const file of readdirSync(directory, { recursive: true, encoding: "utf8" }))
    if (/\.js(on)?$/.test(file)) compress(join(directory, file));
});

// The favicon and PNG icons are drawn in the site's colours (packages/core/src/brand.ts by default), or its logo.
writeBrandIcons(join(root, "apps/server/static"), brand);

for (const [name, entry] of Object.entries(entries)) {
  const bytes = readFileSync(join(output, entry.file)).length;
  console.log(`${name.padEnd(14)} ${entry.file.padEnd(32)} ${(bytes / 1024).toFixed(1)} kB`);
}
