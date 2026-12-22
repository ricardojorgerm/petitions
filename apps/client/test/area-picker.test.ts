// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The area picker orders a catalog's names in the page's language, whatever region the catalog is from. */
import { expect, it, vi } from "vitest";

vi.mock("../src/lib/site/page.ts", async () => {
  const { createTranslator } = await import("@petitions/core/i18n");
  return { readPageData: () => ({ t: createTranslator("sv", {}) }) };
});

it("compares names with the page's language", async () => {
  // The module defines its elements as it loads; this test needs only what it builds before that.
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("customElements", { define: vi.fn() });
  const collator = vi.spyOn(Intl, "Collator");
  try {
    await import("../src/pages/area-picker.ts");
    expect(collator).toHaveBeenCalledWith("sv");
  } finally {
    vi.unstubAllGlobals();
  }
});
