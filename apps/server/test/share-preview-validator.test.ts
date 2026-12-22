// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The link-preview image's validator: a conditional request for the card a requester already has is answered
 * 304 without drawing it, once its visibility has been checked; another card is drawn.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "@petitions/crypto";
import { createCaptureMailer } from "@petitions/adapter-smtp";
import { portugal } from "@petitions/region-pt";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { publish, registerMember } from "@petitions/test-helpers/integration/actors";
import { buildDependencies } from "../src/dependencies.ts";
import { createApp } from "../src/app.ts";
import { qrPng, qrSvg } from "../src/views/social-image.ts";

/** Every rasterization, counted: a stand-in that returns the SVG's bytes instead of drawing them, and fails
 * the first time it is asked for an SVG that says so. */
const drawn = vi.hoisted(() => ({ count: 0, failed: new Set<string>(), held: Promise.resolve() }));
vi.mock("@resvg/resvg-js", () => ({
  renderAsync: async (svg: string) => {
    drawn.count++;
    if (svg.includes("held")) await drawn.held;
    if (svg.includes("fails-once") && !drawn.failed.has(svg)) {
      drawn.failed.add(svg);
      throw new Error("drawing failed");
    }
    return { asPng: () => new TextEncoder().encode(svg) };
  },
}));

describe("the share card's validator", () => {
  let h: TestHarness;
  let app: ReturnType<typeof createApp>;
  let id: string;
  beforeAll(async () => {
    h = await createHarness();
    const author = await registerMember(h);
    id = (await publish(h, author, { slug: "validated-card", closesInDays: 5 })).petitionId;
    const dependencies = await buildDependencies({
      config: h.context.config,
      region: portugal,
      storage: h.context.storage,
      serverSecret: randomBytes(32),
      mailer: createCaptureMailer(),
      clock: h.clock,
    });
    app = createApp(dependencies);
  });
  afterAll(async () => h?.close());

  const image = (etag?: string) =>
    app.request("/validated-card/partilhar/preview.png", etag ? { headers: { "if-none-match": etag } } : {});
  /** Renders other images until the recent-image cache no longer holds the card. */
  const forgetRecentImages = async () => {
    for (let n = 0; n < 64; n++) await qrPng(qrSvg(`https://example.test/${n}`));
  };

  it("answers the card a requester has with 304, drawing nothing, even once the image is no longer kept", async () => {
    const first = await image();
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag")!;
    await forgetRecentImages();
    const before = drawn.count;
    const revalidated = await image(etag);
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("etag")).toBe(etag);
    expect(drawn.count).toBe(before);
    // Another validator is another card: it is drawn.
    expect((await image('"another"')).status).toBe(200);
    expect(drawn.count).toBe(before + 1);
    // The square card is another image under its own validator.
    const square = await app.request("/validated-card/partilhar/preview-square.png");
    expect(square.headers.get("etag")).not.toBe(etag);
  });

  it("draws an image again after a failed drawing, and once for requests made together", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><title>fails-once</title></svg>`;
    await expect(qrPng(svg)).rejects.toThrow("drawing failed");
    const before = drawn.count;
    const [png, again] = await Promise.all([qrPng(svg), qrPng(svg)]);
    expect(new TextDecoder().decode(png)).toBe(svg);
    expect(again).toBe(png);
    expect(drawn.count).toBe(before + 1);
  });

  it("refuses an image at once while too many wait to be drawn, and still draws those", async () => {
    await forgetRecentImages();
    let release = () => {};
    drawn.held = new Promise((resolve) => (release = resolve));
    const waiting = Array.from({ length: 10 }, (_, n) =>
      qrPng(`<svg xmlns="http://www.w3.org/2000/svg"><title>held ${n}</title></svg>`),
    );
    const refused = await app.request("/validated-card/partilhar/preview-square.png");
    expect(refused.status).toBe(503);
    release();
    expect(await Promise.all(waiting)).toHaveLength(10);
    expect((await app.request("/validated-card/partilhar/preview-square.png")).status).toBe(200);
  });

  it("checks visibility before the validator", async () => {
    const etag = (await image()).headers.get("etag")!;
    await h.database.sql`update petitions set moderation_hidden = true where id = ${id}`;
    try {
      expect((await image(etag)).status).toBe(404);
    } finally {
      await h.database.sql`update petitions set moderation_hidden = false where id = ${id}`;
    }
  });
});
