// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, expect, it } from "vitest";
import {
  admit,
  closeEndedGenerations,
  currentEpoch,
  ensureTicketEpochs,
  MEMBERS_GROUP,
  openGroups,
  type CoreContext,
} from "@petitions/core";
import {
  blindTicket,
  deriveAdmissionToken,
  finalizeTicket,
  importTicketPublicKey,
  randomBytes,
  sha256,
} from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { identityCommitment } from "@petitions/crypto/semaphore-identity";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { nextBatch, registerMember, renew } from "@petitions/test-helpers/integration/actors";

let harness: TestHarness;
beforeAll(async () => {
  harness = await createHarness({ anonymityFloor: 3 });
  await ensureTicketEpochs(harness.context);
  for (let index = 0; index < 4; index++) await registerMember(harness);
  await nextBatch(harness);
});
afterAll(() => harness.close());

/** An admission for a fresh identity, signed with the current epoch's admission key. */
async function admission(commitment = identityCommitment(randomBytes(32))) {
  const epoch = (await currentEpoch(harness.context))!;
  const salt = randomBytes(32);
  const token = await deriveAdmissionToken({ epochId: epoch.epochId, commitment, salt });
  const publicKey = await importTicketPublicKey(epoch.keys.admission.publicKeySpki);
  const blinded = await blindTicket(publicKey, token);
  const privateKey = await harness.context.secretBox.open(
    epoch.keys.admission.privateKeySealed!,
    `admission-key:${epoch.epochId}`,
  );
  const signature = await finalizeTicket(publicKey, token, blinded, await blindSignTicket(privateKey, blinded.blinded));
  return { commitment, ticket: { epochId: epoch.epochId, salt, randomizer: blinded.randomizer, signature } };
}

it("on a single database, an admission joins a generation still open when it commits, not one closed meanwhile", async () => {
  const request = await admission();
  // Between the admission's checks and its transaction, a renewal opens a new generation and the old one
  // ends and closes.
  let raced = false;
  const storage = new Proxy(harness.context.storage, {
    get(target, key) {
      if (key === "transaction" && !raced)
        return async (...args: Parameters<typeof target.transaction>) => {
          raced = true;
          expect((await renew(harness)).ok).toBe(true);
          harness.clock.advanceDays(30);
          // With no floor, the date alone closes the older generation.
          harness.changeSettings({ anonymityFloor: 0 });
          expect(await closeEndedGenerations(harness.context)).toBe(1);
          harness.changeSettings({ anonymityFloor: 3 });
          return target.transaction(...args);
        };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const context: CoreContext = { ...harness.context, storage };
  expect((await admit(context, request)).ok).toBe(true);
  expect(raced).toBe(true);
  const [open] = await openGroups(harness.context, MEMBERS_GROUP);
  expect(open).not.toBe(MEMBERS_GROUP);
  expect(await harness.context.storage.findCommitmentBatch(MEMBERS_GROUP, request.commitment)).toBeUndefined();
  expect(await harness.context.storage.findCommitmentBatch(open!, request.commitment)).toBeDefined();
});

it("prefers a generation whose logged members meet the floor, and answers a member of an older one without spending", async () => {
  // The open generation reaches the floor and is logged, then a renewal opens the next one beside it.
  await ensureTicketEpochs(harness.context);
  for (let index = 0; index < 2; index++) expect((await admit(harness.context, await admission())).ok).toBe(true);
  await harness.closeSlot();
  const [older] = await openGroups(harness.context, MEMBERS_GROUP);
  expect((await harness.context.storage.lastLoggedGroupRoot(older!))?.size).toBe(3);
  expect((await renew(harness)).ok).toBe(true);
  const [newest] = await openGroups(harness.context, MEMBERS_GROUP);
  expect(newest).not.toBe(older);
  // A newcomer joins the logged generation, not the empty new one.
  const request = await admission();
  expect((await admit(harness.context, request)).ok).toBe(true);
  expect(await harness.context.storage.hasCommitment(older!, request.commitment)).toBe(true);
  expect(await harness.context.storage.hasCommitment(newest!, request.commitment)).toBe(false);
  // The same identity again, with a new token: the same success, and the token stays unspent.
  const again = await admission(request.commitment);
  expect((await admit(harness.context, again)).ok).toBe(true);
  const token = await deriveAdmissionToken({ ...again.ticket, commitment: again.commitment });
  expect(await harness.context.storage.isAdmissionSpent(await sha256(token))).toBe(false);
  expect(await harness.context.storage.hasCommitment(newest!, request.commitment)).toBe(false);
});
