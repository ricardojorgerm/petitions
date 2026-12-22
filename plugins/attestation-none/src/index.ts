// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** An explicit provider for deployments without identity attestation. */
import { err, type AttestationProvider } from "@petitions/core";

export const attestationNone: AttestationProvider = {
  id: "attestation-none",
  version: 1,
  displayNameKey: "attestation.none.name",
  inputs: [],
  runsAt: "browser",
  evidenceKind: "none",
  dataSeenKey: "attestation.none.dataSeen",
  async verify() {
    return err("attestation-unavailable");
  },
};
