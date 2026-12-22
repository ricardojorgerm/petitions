// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { bytesEqual } from "@petitions/crypto/primitives";

/** The action recorded under a request's nonce, when it carried this very request: what an exact retry answers. */
export const sameRequest = <Recorded extends { requestHash: Uint8Array | null }>(
  recorded: Recorded | undefined,
  requestHash: Uint8Array,
): Recorded | undefined =>
  recorded?.requestHash && bytesEqual(recorded.requestHash, requestHash) ? recorded : undefined;
