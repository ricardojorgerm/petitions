// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { createHash } from "node:crypto";

/** The Subresource Integrity value of a served file. */
export function sriHash(content: Buffer | string): string {
  return `sha384-${createHash("sha384").update(content).digest("base64")}`;
}
