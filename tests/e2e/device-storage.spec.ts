// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Real IndexedDB concurrency and rollback, including separate tabs sharing a new profile. */
import { build } from "esbuild";
import { expect } from "@playwright/test";
import { test } from "./support.ts";
import type { DeviceTable } from "../../apps/client/src/lib/site/device-tables.ts";

/** Two tables over the real device store, declared once per page (the module is evaluated once). */
const compiled = await build({
  stdin: {
    contents: `
      import { deviceTable, isNumber, shaped } from "./apps/client/src/lib/site/device-tables.ts";
      export const race = deviceTable({
        prefix: "race:",
        sealed: true,
        decode: (value) => shaped(value, { index: isNumber, item: isNumber }),
        scope: "device",
      });
      export const rollback = deviceTable({
        prefix: "rollback",
        sealed: false,
        decode: (value) => shaped(value, { count: isNumber }),
        scope: "device",
      });`,
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
});
const source = compiled.outputFiles[0]!.text;
interface Review {
  race: DeviceTable<{ index: number; item: number }>;
  rollback: DeviceTable<{ count: number }>;
}

test("concurrent first writes share one holding key and failed updates roll back", async ({ context, page }) => {
  await context.route("**/storage-review.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: source }),
  );
  const other = await context.newPage();
  await Promise.all([page.goto("/ajuda"), other.goto("/ajuda")]);
  await Promise.all(
    [page, other].map((tab, index) =>
      tab.evaluate(async (index) => {
        const { race } = (await import("/storage-review.js" as string)) as Review;
        await Promise.all(Array.from({ length: 20 }, (_, item) => race.put(`${index}:${item}`, { index, item })));
      }, index),
    ),
  );
  for (const tab of [page, other]) {
    const result = await tab.evaluate(async () => {
      const { race, rollback } = (await import("/storage-review.js" as string)) as Review;
      const entries = await race.list();
      await rollback.put("", { count: 1 });
      let failure = "";
      try {
        await rollback.update("", (current) => {
          current!.count = 99;
          throw new Error("change refused");
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : "unknown";
      }
      return { count: entries.length, failure, after: await rollback.get() };
    });
    expect(result).toEqual({ count: 40, failure: "change refused", after: { count: 1 } });
  }
});
