// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { beforeEach, describe, expect, it, vi } from "vitest";

const fields = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const field = (id: string) => {
  if (!fields.has(id))
    fields.set(id, {
      id,
      value: "",
      textContent: "",
      className: "",
      setCustomValidity: () => undefined,
      setAttribute: () => undefined,
    });
  return fields.get(id)!;
};
vi.mock("../src/lib/site/dom.ts", async (original) => ({
  ...(await original<typeof import("../src/lib/site/dom.ts")>()),
  byId: (id: string) => field(id),
}));
vi.mock("../src/lib/site/api.ts", () => ({ post: async () => ({ available: true }) }));
vi.mock("../src/pages/create/context.ts", () => ({
  value: (id: string) => String(field(id)["value"]),
  slugify: (text: string) =>
    text
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60),
  t: { t: (key: string) => key },
  editor: { draft: undefined },
}));

const slug = await import("../src/pages/create/slug.ts");
const draft = (title: string, address: string) => ({ title, slug: address }) as never;

describe("the address when a draft is chosen", () => {
  beforeEach(() => fields.clear());

  it("drops the message the previous draft left", () => {
    field("slug-status")["textContent"] = "create.slug.unavailable";
    field("slug")["value"] = "x";
    slug.resetSlug(draft("Árvores no bairro", "x"));
    expect(field("slug-status")["textContent"]).toBe("");
  });

  it("keeps a short title's generated address following the title", () => {
    const generated = slug.generatedSlug("Ab");
    expect(generated).toMatch(/^peticao-/);
    field("slug")["value"] = generated;
    slug.resetSlug(draft("Ab", generated));
    field("title")["value"] = "Árvores novas";
    slug.updateAutomaticSlug();
    expect(field("slug")["value"]).toBe("arvores-novas");
    // An address the author wrote for that title stays theirs.
    field("slug")["value"] = "o-meu-endereco";
    slug.resetSlug(draft("Ab", "o-meu-endereco"));
    field("title")["value"] = "Outro título";
    slug.updateAutomaticSlug();
    expect(field("slug")["value"]).toBe("o-meu-endereco");
  });
});
