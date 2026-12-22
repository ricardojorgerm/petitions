// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The purposes a ticket epoch holds a key for (docs/protocol.md#2-blind-signatures-and-keys), and the names each key is
 * announced and sealed under. A leaf, so the archive format, the transparency payloads and the epoch service can all
 * name them.
 */

/**
 * Every key an epoch holds, in the order they are made: its ticket key, then its admission, guest and guest
 * withdrawal keys.
 */
export const KEY_PURPOSES = ["ticket", "admission", "guest", "guest-withdrawal"] as const;

export type KeyPurpose = (typeof KEY_PURPOSES)[number];

/** The transparency log kind that announces a purpose's key. */
export const keyName = <P extends KeyPurpose>(purpose: P) => `${purpose}-key` as const;

/** The secret-box label a purpose's private key is sealed under. */
export const keySealLabel = (purpose: KeyPurpose, epochId: string) => `${keyName(purpose)}:${epochId}`;
