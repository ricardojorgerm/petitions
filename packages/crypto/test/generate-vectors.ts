// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

// Regenerates vectors.json. Run only for a deliberate protocol version change.
import { writeFileSync } from "node:fs";
import { computeProtocolVectors } from "./vectors.ts";
writeFileSync(
  new URL("./vectors.json", import.meta.url),
  JSON.stringify(await computeProtocolVectors(), null, 2) + "\n",
);
