// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Build assets: atomic output replacement, manifest parsing, and brand icons in the site's colours. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { readBrandFiles } from "../src/brand-files.ts";
import { writeBrandIcons } from "../src/build/brand-icons.ts";
import { replaceWhenBuilt } from "../src/build/output.ts";
import { loadAssetManifest } from "../src/dependencies.ts";

const root = mkdtempSync(join(tmpdir(), "build-assets-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("reads no entries when there is no manifest, and refuses one it cannot read", () => {
  const file = (name: string, text?: string) => {
    const path = join(root, name);
    if (text !== undefined) writeFileSync(path, text);
    return pathToFileURL(path);
  };
  expect(loadAssetManifest(file("absent.json")).entries).toEqual({});
  const entries = { sign: { file: "sign-ABC.js", integrity: "sha384-x" } };
  expect(loadAssetManifest(file("sound.json", JSON.stringify({ entries }))).entries).toEqual(entries);
  for (const [name, text] of [
    ["truncated.json", '{"entries": {"sign": '],
    ["shapeless.json", '{"entries": []}'],
    ["empty.json", ""],
  ] as const)
    expect(() => loadAssetManifest(file(name, text)), name).toThrow("asset manifest");
});

it("draws brand icons in the site's colours, the dark-theme favicon matching dark pages", () => {
  const iconsFor = (name: string, accentColor?: string) => {
    const directory = join(root, name);
    mkdirSync(directory);
    const brand = readBrandFiles({ accentColor }, directory);
    writeBrandIcons(directory, brand);
    return {
      favicon: readFileSync(join(directory, "favicon.svg"), "utf8"),
      icon: readFileSync(join(directory, "icon-192.png")),
      darkAccent: /:root\[data-theme="dark"\] \{[^}]* --accent: (#\w+);/.exec(brand.colours?.css ?? "")?.[1],
    };
  };
  const builtIn = iconsFor("brand");
  const red = iconsFor("red", "#a01010");
  expect(red.favicon).toContain(".tile{fill:#a01010}");
  expect(red.icon.equals(builtIn.icon)).toBe(false);
  expect(red.favicon).toContain(`.tile{fill:${red.darkAccent}}`);
  expect(builtIn.favicon).toBe(readFileSync(new URL("../static/favicon.svg", import.meta.url), "utf8"));
});

it("keeps the old output when the build fails, and replaces it whole when the build finishes", async () => {
  const target = join(root, "build");
  mkdirSync(target);
  writeFileSync(join(target, "manifest.json"), "old");
  await expect(
    replaceWhenBuilt(target, async (directory) => {
      writeFileSync(join(directory, "half.js"), "");
      throw new Error("esbuild failed");
    }),
  ).rejects.toThrow("esbuild failed");
  expect(readdirSync(target)).toEqual(["manifest.json"]);

  await replaceWhenBuilt(target, async (directory) => writeFileSync(join(directory, "manifest.json"), "new"));
  expect(readdirSync(target)).toEqual(["manifest.json"]);
  await replaceWhenBuilt(join(root, "first"), async (directory) => writeFileSync(join(directory, "a.js"), ""));
  expect(existsSync(join(root, "first", "a.js"))).toBe(true);
});

it("keeps light and dark theme CSS color tokens above WCAG AA 4.5:1 contrast", () => {
  const css = readFileSync(new URL("../static/style.css", import.meta.url), "utf8");
  const parseBlock = (pattern: RegExp) =>
    Object.fromEntries(
      [...(pattern.exec(css)?.[1] ?? "").matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})/gi)].map(([, k, v]) => [k!, v!]),
    );
  const luminance = (hex: string) =>
    [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const contrast = (a: string, b: string) => {
    const [x, y] = [luminance(a), luminance(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  for (const [name, tokens] of [
    ["light", parseBlock(/:root\s*\{([\s\S]*?)\}/)],
    ["dark", parseBlock(/:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\}/)],
  ] as const) {
    expect(contrast(tokens["--button-text"]!, tokens["--accent"]!), `${name} button`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent"]!, tokens["--surface"]!), `${name} accent/surface`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--accent"]!, tokens["--surface-2"]!), `${name} accent/surface-2`).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrast(tokens["--text"]!, tokens["--accent-soft"]!), `${name} text/accent-soft`).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(tokens["--accent"]).not.toBe(tokens["--error"]);
    expect(tokens["--accent"]).not.toBe(tokens["--warn"]);
  }
});
