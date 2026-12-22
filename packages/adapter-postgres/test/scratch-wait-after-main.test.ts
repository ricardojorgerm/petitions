// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** When a signer is answered: only once a journal tick that began after main's transaction ended is durable. */
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import type { Storage } from "@petitions/core";
import {
  prepareSignature,
  publish,
  registerMember,
  submitBody,
  type PublishedPetition,
  type Member,
} from "@petitions/test-helpers/integration/actors";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { hasScratchJournals, relayedJournal, splitPublication } from "@petitions/test-helpers/integration/scratch";
import type { Relay } from "@petitions/test-helpers/integration/scratch-relay";
import { ScratchBusy } from "../src/scratch.ts";

/** The journal writes at every whole second of the wall clock. */
const wholeSecondAfter = (ms: number) => (Math.floor(ms / 1000) + 1) * 1000;

/** A signer, a petition and a split publication whose node's journal goes through `journal`. */
async function signingOnScratch(h: TestHarness, journal: Relay) {
  const author = await registerMember(h);
  const signer = await registerMember(h);
  await registerMember(h);
  await h.closeSlot();
  const petition = await publish(h, author, { slug: "wait-after-main" });
  await h.closeSlot();
  const split = await splitPublication({ main: h.database.sql, context: h.context, journal: journal.url });
  await split.publish(h.context);
  h.context.intake = split.intake;
  return { signer, petition, split };
}

/** Main's storage, whose transactions run `beforeCommit` once their work is done, before they commit. */
function holdingCommit(storage: Storage, beforeCommit: () => Promise<void>): Storage {
  return {
    ...storage,
    transaction: (work) =>
      storage.transaction(async (transaction) => {
        const result = await work(transaction);
        await beforeCommit();
        return result;
      }),
  };
}

const signatureOf = async (h: TestHarness, signer: Member, petition: PublishedPetition, name: string) =>
  (await prepareSignature(h, signer, petition, { fullName: name })).body;

it.skipIf(!hasScratchJournals)(
  "answers a signature only after a tick that began once main's transaction ended, even when its own tick came before",
  async () => {
    const h = await createHarness();
    const journal = await relayedJournal();
    try {
      const { signer, petition } = await signingOnScratch(h, journal);
      const body = await signatureOf(h, signer, petition, "Synthetic held commit");
      let mainEnded = 0;
      // Main's commit is held past the next whole second, so a tick comes while the signature waits in main's transaction.
      h.context.storage = holdingCommit(h.context.storage, async () => {
        await sleep(wholeSecondAfter(Date.now()) + 100 - Date.now());
        mainEnded = Date.now();
      });
      const answer = await submitBody(h, body);
      const answeredAt = Date.now();

      expect(answer.ok).toBe(true);
      expect(answeredAt).toBeGreaterThanOrEqual(wholeSecondAfter(mainEnded));
    } finally {
      await h.close();
    }
  },
  60_000,
);

it.skipIf(!hasScratchJournals)(
  "holds a signature's answer while the tick after main's transaction is held, and answers once it is durable",
  async () => {
    const h = await createHarness();
    const journal = await relayedJournal();
    try {
      const { signer, petition } = await signingOnScratch(h, journal);
      const body = await signatureOf(h, signer, petition, "Synthetic held tick");
      let mainEnded = 0;
      // As main's transaction ends, the journal stops answering for 1.5 s: within the 3 s a journal may take.
      h.context.storage = holdingCommit(h.context.storage, async () => {
        mainEnded = Date.now();
        journal.silence();
        setTimeout(() => void journal.heal(), 1_500);
      });
      const answer = await submitBody(h, body);
      const answeredAt = Date.now();

      expect(answer.ok).toBe(true);
      expect(answeredAt).toBeGreaterThanOrEqual(mainEnded + 1_500);
    } finally {
      await journal.heal();
      await h.close();
    }
  },
  60_000,
);

it.skipIf(!hasScratchJournals)(
  "answers busy when the journal fails after main's transaction ended, then accepts the same body once and counts it once",
  async () => {
    const h = await createHarness();
    const journal = await relayedJournal();
    try {
      const { signer, petition, split } = await signingOnScratch(h, journal);
      const body = await signatureOf(h, signer, petition, "Synthetic retried signer");
      const before = await h.database.countSubmissions(petition.petitionId);
      const storage = h.context.storage;
      // Main's transaction ends; then the journal answers nothing for longer than a journal may take.
      h.context.storage = holdingCommit(storage, async () => journal.silence());
      await expect(submitBody(h, body)).rejects.toBeInstanceOf(ScratchBusy);

      h.context.storage = storage;
      await journal.heal();
      expect((await submitBody(h, body)).ok).toBe(true);
      expect((await submitBody(h, body)).ok).toBe(true);
      h.clock.advanceMinutes(h.context.settings().slotMinutes);
      await split.publish(h.context);
      expect(await h.database.countSubmissions(petition.petitionId)).toBe(before + 1);
    } finally {
      await journal.heal();
      await h.close();
    }
  },
  60_000,
);
