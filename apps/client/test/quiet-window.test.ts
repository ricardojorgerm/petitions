// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The device's record of its last signature, shared by its tabs: clearing an old one never clears a newer one. */
import { beforeEach, expect, it, vi } from "vitest";

const device = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  afterRead: undefined as (() => void) | undefined,
}));
vi.mock("../src/lib/site/device-store.ts", async () => {
  const store = (await import("./device-memory.ts")).memoryDeviceStore(device.values);
  return {
    ...store,
    getRecord: async (key: string) => {
      const value = await store.getRecord(key);
      device.afterRead?.();
      return value;
    },
  };
});
// The site's window after a signature, as the page's data gives it.
vi.mock("../src/lib/site/page.ts", () => ({ loadedPageData: () => ({ identifiedWindowHours: 6 }) }));
const { hasSignaturePrivacyWindowElapsed, lastIdentified, lastSignature, noteSignature } =
  await import("../src/lib/site/identified.ts");
const { useTables } = await import("../src/lib/site/device-tables.ts");
const { sweepDevicePrivacy } = await import("../src/lib/site/retention.ts");

useTables(lastIdentified, lastSignature);

beforeEach(() => {
  device.values.clear();
  device.afterRead = undefined;
});

it("only reads the signature time when asked whether the window has passed", async () => {
  const old = Date.now() - 7 * 3_600_000;
  device.values.set("last-signature", old);
  expect(await hasSignaturePrivacyWindowElapsed(6)).toBe(true);
  expect(device.values.get("last-signature")).toBe(old);
});

it("keeps a signature recorded while the sweep was deleting the old time", async () => {
  device.values.set("last-signature", Date.now() - 7 * 3_600_000);
  let signed: Promise<void> | undefined;
  // Another writer records a signature as soon as the sweep has read the old time: it waits for the record's
  // lock, so it is written after the deletion, never undone by it.
  device.afterRead = () => {
    device.afterRead = undefined;
    signed = noteSignature();
  };
  await sweepDevicePrivacy();
  await signed;
  expect(device.values.get("last-signature")).toBeGreaterThanOrEqual(Date.now());
  expect(await hasSignaturePrivacyWindowElapsed(6)).toBe(false);
});
