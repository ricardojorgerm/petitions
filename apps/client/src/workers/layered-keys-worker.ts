// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/// <reference lib="webworker" />
/** The layered keys worker, serving `layeredKeyHandlers`. */
import { layeredKeyHandlers, type LayeredKeyOperations } from "./layered-keys-core.ts";
import { serveOperations } from "./messaging.ts";

serveOperations<LayeredKeyOperations>(layeredKeyHandlers);
