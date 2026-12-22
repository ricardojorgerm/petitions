// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/** The signing worker, serving `signingHandlers`. */
import { serveOperations } from "./messaging.ts";
import { signingHandlers, type SigningOperations } from "./signing-core.ts";

serveOperations<SigningOperations>(signingHandlers);
