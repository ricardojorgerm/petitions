// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The public part of each ticket epoch, kept in this process so that redeeming a ticket does not read its key
 * from main for every request. Everything kept is announced in the transparency log; nothing of a request is.
 */
import { slotEnd, slotNumber } from "./dates.ts";
import type { KeyPurpose } from "./key-purposes.ts";
import type { TicketKeyRow } from "./rows.ts";

/** What anyone may know of an epoch: its window, its protocol and each purpose's public key. */
export interface PublicEpoch extends Readonly<Omit<TicketKeyRow, "keys">> {
  readonly publicKeys: Readonly<Record<KeyPurpose, Uint8Array>>;
}

export function publicPartOf({ keys, ...epoch }: TicketKeyRow): PublicEpoch {
  const publicKeys = Object.fromEntries(
    Object.entries(keys).map(([purpose, key]) => [purpose, key.publicKeySpki]),
  ) as Record<KeyPurpose, Uint8Array>;
  return { ...epoch, publicKeys };
}

/**
 * Epochs as main last gave them. An epoch's row changes once, when its keys are destroyed at `redeemUntil`:
 * each is kept to the end of the public clock's slot it was read in, and never to `redeemUntil`. Only epochs
 * main holds are kept (one a week), so a new epoch is found by the first read after it is made.
 */
export class PublicEpochCache {
  readonly #kept = new Map<string, { epoch: PublicEpoch; until: number }>();

  /** The epoch as kept, while it may still be served at `now`. */
  at(epochId: string, now: Date): PublicEpoch | undefined {
    const kept = this.#kept.get(epochId);
    if (kept && now.getTime() < kept.until) return kept.epoch;
    this.#kept.delete(epochId);
    return undefined;
  }

  /** Keeps `epoch`, read at `now`, for the rest of that slot. */
  keep(epoch: PublicEpoch, now: Date, slotMinutes: number): void {
    const slotEnds = slotEnd({ slotNo: slotNumber(now, slotMinutes), slotMinutes });
    const until = Math.min(slotEnds.getTime(), epoch.redeemUntil.getTime());
    this.#kept.set(epoch.epochId, { epoch, until });
  }
}
