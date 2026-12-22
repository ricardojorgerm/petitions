// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/** The ML-DSA passkey verifier as a worker of its own, which the worker that needs it starts on first use. */
import { verifyMlDsa } from "@petitions/crypto/ml-dsa-verify";
import { serveOperations } from "./messaging.ts";
import type { MlDsaOperations } from "./ml-dsa-verifier.ts";

serveOperations<MlDsaOperations>({ verify: (request) => verifyMlDsa(...request.input) });
