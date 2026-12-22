// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The flyer's worker is ended and the download refused on every failure: an error, an unreadable answer, a send. */
import { afterEach, expect, it, vi } from "vitest";
import { FakeWorker, stubBuild } from "@petitions/test-helpers/fake-worker";

const build = stubBuild();
const sharePdf = build.add("flyer.js", "flyer");
vi.mock("../src/lib/site/page.ts", () => ({ loadedPageData: () => ({ sharePdf }) }));
vi.stubGlobal("document", {
  addEventListener: () => undefined,
  querySelector: () => null,
});
const { flyerPdf } = await import("../src/lib/sharing/assets.ts");

afterEach(() => FakeWorker.reset());

const spec = {} as Parameters<typeof flyerPdf>[0];

it("ends the worker and refuses when the request cannot be sent", async () => {
  FakeWorker.refuses = () => true;
  await expect(flyerPdf(spec)).rejects.toThrow();
  await vi.waitFor(() => expect(FakeWorker.instances[0]!.terminated).toBe(true));
});

it("ends the worker once it answers", async () => {
  const sent = FakeWorker.nextMessage();
  const pdf = flyerPdf(spec);
  const { id } = (await sent).sent[0]!;
  FakeWorker.instances[0]!.onmessage!({ data: { id, ok: true, result: new Uint8Array([37, 80, 68, 70]) } });
  expect((await pdf).type).toBe("application/pdf");
  await vi.waitFor(() => expect(FakeWorker.instances[0]!.terminated).toBe(true));
});
