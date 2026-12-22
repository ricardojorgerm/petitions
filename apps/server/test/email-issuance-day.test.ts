// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The day a request counts on when the site's day turns while it is checked: an admission-bearing ticket email
 * reserves its admission place on the day the route counted its email on, and a signature counts on the day
 * of the slot it is filed in.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, currentEpoch, ensureTicketEpochs, issueWithEmail, today, SITE_WIDE } from "@petitions/core";
import { blindTicket, deriveAdmissionToken, importTicketPublicKey, randomBytes, toBase64Url } from "@petitions/crypto";
import { identityCommitment } from "@petitions/crypto/semaphore-identity";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import {
  nextBatch,
  prepareSignature,
  publish,
  registerMember,
  submitBody,
} from "@petitions/test-helpers/integration/actors";
import { prepareTicket } from "../../../apps/client/src/protocol/ticket.ts";

describe("an email request's day", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await createHarness();
    await ensureTicketEpochs(harness.context);
  });
  afterAll(() => harness.close());

  it("puts the admission place on the day the email counts on when midnight passes during the checks", async () => {
    const epoch = (await currentEpoch(harness.context))!;
    const token = await deriveAdmissionToken({
      epochId: epoch.epochId,
      commitment: identityCommitment(randomBytes(32)),
      salt: randomBytes(32),
    });
    const admission = await blindTicket(await importTicketPublicKey(epoch.keys.admission.publicKeySpki), token);
    const ticket = await prepareTicket({ epochId: epoch.epochId, epochPublicKeySpki: epoch.keys.ticket.publicKeySpki });
    const { storage } = harness.context;
    const day = today(harness.context);
    const before = await storage.budgetSpent("admission", SITE_WIDE, day);

    // The route reads the day, then the limits: the site's day turns between the two.
    const readLimits = storage.getSiteLimits;
    let turned = false;
    storage.getSiteLimits = (...args) => {
      if (!turned) {
        turned = true;
        harness.clock.advanceDays(1);
      }
      return readLimits(...args);
    };
    try {
      expect(
        await issueWithEmail(harness.context, {
          epochId: epoch.epochId,
          blinded: ticket.blinded,
          email: "midnight@example.org",
          morePrivate: false,
          pendingId: toBase64Url(randomBytes(16)),
          admissionBlinded: admission.blinded,
        }),
      ).toEqual({ ok: true, value: undefined });
    } finally {
      storage.getSiteLimits = readLimits;
    }
    expect(turned).toBe(true);
    expect(await storage.budgetSpent("admission", SITE_WIDE, day)).toBe(before + 1);
    expect(await storage.budgetSpent("admission", SITE_WIDE, addDays(day, 1))).toBe(0);
  });

  it("refuses a signature checked on the closing day but filed after its midnight", async () => {
    const author = await registerMember(harness);
    const signer = await registerMember(harness);
    await registerMember(harness);
    await nextBatch(harness);
    const petition = await publish(harness, author, { closesInDays: 1 });
    const { closesOn } = (await harness.context.storage.getPetition(petition.petitionId))!;
    // The closing day's last minute.
    const lastMinute = Date.parse(`${closesOn}T23:59:00Z`) - harness.clock.now().getTime();
    harness.clock.advanceMinutes(lastMinute / 60_000);
    await ensureTicketEpochs(harness.context);
    const { body } = await prepareSignature(harness, signer, petition, { fullName: "Ana Lopes" });

    // Midnight passes between the checks and the transaction that files the signature.
    const { storage } = harness.context;
    const transaction = storage.transaction;
    storage.transaction = (work) => {
      storage.transaction = transaction;
      harness.clock.advanceMinutes(2);
      return transaction(work);
    };
    try {
      expect(await submitBody(harness, body)).toEqual({ ok: false, error: "petition-closed" });
    } finally {
      storage.transaction = transaction;
    }
  });
});
