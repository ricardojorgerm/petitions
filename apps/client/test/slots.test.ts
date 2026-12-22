// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { newKeyring } from "@petitions/crypto";
import { findDeviceSlot, claimDeviceSlot } from "../src/lib/account/slots.ts";

describe("allowance slots in the keyring", () => {
  it("reclaims a valid slot when capacity shrinks", () => {
    const keyring = newKeyring();
    claimDeviceSlot(keyring, "a", 3, 10);
    claimDeviceSlot(keyring, "b", 3, 20);
    claimDeviceSlot(keyring, "c", 3, 30);
    expect(findDeviceSlot(keyring, "c", 1)).toBeUndefined();
    expect(claimDeviceSlot(keyring, "c", 1, 40)).toBe(true);
    expect(findDeviceSlot(keyring, "c", 1)).toBe(0);
    expect(Object.keys(keyring.slots!)).toEqual(["0"]);
  });
  it("a device takes a free slot, then the one taken longest ago; never two", () => {
    const keyring = newKeyring();
    expect(claimDeviceSlot(keyring, "a", 3, 10)).toBe(true);
    expect(claimDeviceSlot(keyring, "a", 3, 11)).toBe(false);
    claimDeviceSlot(keyring, "b", 3, 20);
    claimDeviceSlot(keyring, "c", 3, 30);
    expect([findDeviceSlot(keyring, "a", 3), findDeviceSlot(keyring, "b", 3), findDeviceSlot(keyring, "c", 3)]).toEqual(
      [0, 1, 2],
    );
    // All taken: a fourth device takes the slot assigned longest ago (a's), and a has none any more.
    expect(claimDeviceSlot(keyring, "d", 3, 40)).toBe(true);
    expect(findDeviceSlot(keyring, "d", 3)).toBe(0);
    expect(findDeviceSlot(keyring, "a", 3)).toBeUndefined();
    claimDeviceSlot(keyring, "a", 3, 50);
    expect(findDeviceSlot(keyring, "a", 3)).toBe(1);
  });

  it("takes nothing while admission is off", () => {
    const keyring = newKeyring();
    expect(claimDeviceSlot(keyring, "a", 0, 10)).toBe(false);
    expect(keyring.slots).toBeUndefined();
  });
});
