// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The device's one record, shared by its tabs, of its last account-identified request and its last signature.
 * Background identified requests wait until the device has been quiet for the window after a signature, and the signing
 * page reads it to decide whether a signature needs the email confirmation. Plain timestamps, never sent.
 */
import { deviceTable, type DeviceTable } from "./device-tables.ts";
import { loadedPageData } from "./page.ts";

const time = (stored: unknown) => (typeof stored === "number" ? stored : undefined);
/** The site's identified window, in hours: background identified work waits this long after a signature. */
const signatureWindow = () => loadedPageData()?.identifiedWindowHours;
/** The time of the device's last identified request. */
export const lastIdentified = /* @__PURE__ */ deviceTable<number>({
  prefix: "last-identified",
  sealed: false,
  decode: time,
  scope: "device",
});
/**
 * The time of its last signature, rounded up. The sweep forgets it once the configured window after it has
 * passed, since the window no longer needs it; only under the record's lock, so a signature made meanwhile in
 * another tab stays.
 */
export const lastSignature = /* @__PURE__ */ deviceTable<number>({
  prefix: "last-signature",
  sealed: false,
  decode: time,
  scope: "device",
  expiresAt: (signed) => {
    const hours = signatureWindow();
    return hours === undefined ? undefined : signed + hours * 3_600_000;
  },
});

/** After any request that carries the session cookie. Never fails the request it follows. */
export function noteIdentified(): void {
  void lastIdentified.put("", Date.now()).catch(() => undefined);
}

/** When a signature is about to be sent. */
export async function noteSignature(): Promise<void> {
  if (signatureWindow() === 0) return;
  // Coarse upper boundary: background identified work never resumes earlier than the actual window.
  const slot = 15 * 60_000;
  const signed = Math.ceil(Date.now() / slot) * slot;
  await lastSignature.update("", () => signed).catch(() => undefined);
}

const read = (table: DeviceTable<number>) => table.get().catch(() => undefined);

export const lastIdentifiedAt = () => read(lastIdentified);
const lastSignatureAt = () => read(lastSignature);

/** How long until `hours` have passed since this device's last signature (0 when they have). */
export async function quietRemaining(hours: number, now = Date.now()): Promise<number> {
  if (hours === 0) return 0;
  const signed = await lastSignatureAt();
  return signed === undefined ? 0 : Math.max(0, signed + hours * 3_600_000 - now);
}

/** Whether `hours` have passed since this device's last signature (true if it never signed). It only reads. */
export const hasSignaturePrivacyWindowElapsed = async (hours: number) => (await quietRemaining(hours)) === 0;

/** Whether this device made an identified request within the site's window (`identifiedWindowHours`). */
export async function identifiedRecently(now = Date.now()): Promise<boolean> {
  const identified = await lastIdentifiedAt();
  return identified !== undefined && now - identified < (signatureWindow() ?? 0) * 3_600_000;
}
