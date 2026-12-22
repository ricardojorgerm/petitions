// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The primitives entry, for code that binds its own values. Nothing here opens a sealed message. */
export * from "./encoding.ts";
export * from "./secret.ts";
export * from "./jcs.ts";
export * from "./hash.ts";
export { sealBytes } from "#sealing";
