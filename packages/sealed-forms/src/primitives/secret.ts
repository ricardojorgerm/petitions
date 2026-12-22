// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Branded secret values. `Secret<T>` marks values that must never be logged, persisted in clear or sent to the
 * server. A plain `T` is refused where a `Secret<T>` is required, so a value becomes a secret only by `asSecret`;
 * the other way round a `Secret<T>` is still a `T`.
 *
 * The lint rule `no-secret-logging` does not read the brand: it flags `console.*` calls whose arguments mention a
 * name like `secret`, `nullifier`, `privateKey` or `token`, so a secret under another name, or behind a logger
 * wrapper, is not caught. `wipe` zeroes best-effort: engines may keep copies.
 */

declare const secretBrand: unique symbol;

export type Secret<T> = T & { readonly [secretBrand]: true };

export function asSecret<T>(value: T): Secret<T> {
  return value as Secret<T>;
}

export function wipe(bytes: Uint8Array | undefined): void {
  if (bytes) bytes.fill(0);
}
