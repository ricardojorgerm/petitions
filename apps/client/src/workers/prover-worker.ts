// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/** The prover Web Worker (classic, bundled as IIFE), loaded only when a commitment or proof is needed. */
import { serveOperations } from "./messaging.ts";
import { proverHandlers, type ProverOperations } from "./prover-core.ts";

serveOperations<ProverOperations>(proverHandlers);
