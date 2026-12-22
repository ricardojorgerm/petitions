// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The device's weekly allowance slot: each device that gets the account takes a free slot in the keyring, or the one
 * taken longest ago. The keyring is encrypted, so the site never learns which device holds which slot. Taken only at
 * identified moments (creating the account, signing in, recovery), never next to a signature.
 */
import { toBase64Url, randomBytes, type Keyring } from "@petitions/crypto";
import { deviceTable } from "../site/device-tables.ts";
import { loadedPageData } from "../site/page.ts";

/**
 * The page's slots per account: 0 while admission is off, or before the page has read its data, so no slot is taken.
 */
export const slotCount = (): number => loadedPageData()?.ticketSlots ?? 0;

/**
 * A random id for this browser profile, chosen by the first tab to need it. It goes only into the encrypted keyring.
 */
export const deviceIds = /* @__PURE__ */ deviceTable<string>({
  prefix: "device-id",
  sealed: false,
  decode: (stored) => (typeof stored === "string" ? stored : undefined),
  scope: "device",
});
export async function deviceId(): Promise<string> {
  const fresh = toBase64Url(randomBytes(16));
  return (await deviceIds.update("", (current) => current ?? fresh).catch(() => fresh)) ?? fresh;
}

/** The slot of `keyring` that `device` holds among the first `slots` slots, or `undefined` when it holds none. */
export function findDeviceSlot(keyring: Keyring, device: string, slots = slotCount()): number | undefined {
  const entry = Object.entries(keyring.slots ?? {}).find(
    ([slot, holder]) => Number(slot) >= 0 && Number(slot) < slots && holder.device === device,
  );
  return entry ? Number(entry[0]) : undefined;
}

/** Gives this device a slot in `keyring`: a free one, else the one taken longest ago. Returns whether it changed. */
export function claimDeviceSlot(keyring: Keyring, device: string, slots: number, now: number): boolean {
  if (slots <= 0 || findDeviceSlot(keyring, device, slots) !== undefined) return false;
  const taken = Object.fromEntries(
    Object.entries(keyring.slots ?? {}).filter(([slot, holder]) => Number(slot) < slots && holder.device !== device),
  );
  let chosen = 0;
  for (let slot = 0; slot < slots; slot++) {
    if (!taken[slot]) {
      chosen = slot;
      break;
    }
    if (taken[slot]!.at < taken[chosen]!.at) chosen = slot;
  }
  taken[chosen] = { device, at: now };
  keyring.slots = taken;
  return true;
}
