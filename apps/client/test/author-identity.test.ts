// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { expect, it } from "vitest";
import {
  decryptKeyring,
  encryptKeyring,
  fromBase64Url,
  newKeyring,
  randomBytes,
  signingScope,
} from "@petitions/crypto";
import { computeNullifier, identityCommitment } from "@petitions/crypto/semaphore-identity";
import { ensureAuthorIdentity } from "../src/lib/petitions/author-identity.ts";

it("lazily adds one durable author identity without changing anonymous membership or withdrawals", async () => {
  const keyring = newKeyring();
  const ordinary = keyring.identitySecret;
  const scope = await signingScope("already-signed-petition");
  const existingNullifier = computeNullifier(fromBase64Url(ordinary), scope);
  const commitment = identityCommitment(fromBase64Url(ordinary));
  expect(keyring.authorIdentitySecret).toBeUndefined();
  const author = ensureAuthorIdentity(keyring);
  expect(author).not.toBe(ordinary);
  expect(ensureAuthorIdentity(keyring)).toBe(author);
  const amk = randomBytes(32);
  const restored = await decryptKeyring(amk, "account", await encryptKeyring(amk, "account", keyring));
  expect(ensureAuthorIdentity(restored)).toBe(author);
  expect(restored.identitySecret).toBe(ordinary);
  expect(identityCommitment(fromBase64Url(restored.identitySecret))).toBe(commitment);
  expect(computeNullifier(fromBase64Url(restored.identitySecret), scope)).toBe(existingNullifier);
  expect(computeNullifier(fromBase64Url(author), scope)).not.toBe(existingNullifier);
});
