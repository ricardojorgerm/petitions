// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Small checks for decoding JSON read as unknown: what opened from a seal, which any holder of the public key
 * could have sealed, or what was read back from device storage.
 */

export const isString = (value: unknown): value is string => typeof value === "string";

/** Copies only the listed own properties of `value`. */
export const pick = <T extends object, K extends keyof T & string>(value: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => (keys as readonly string[]).includes(key))) as Pick<T, K>;
