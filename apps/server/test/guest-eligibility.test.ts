// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureTicketEpochs, publishPetition } from "@petitions/core";
import { createHarness, type TestHarness } from "@petitions/test-helpers/integration/harness";
import { preparePublish, registerMember, type Member } from "@petitions/test-helpers/integration/actors";

describe("guest eligibility: a signed term of the petition, set at publication", () => {
  let harness: TestHarness;
  let author: Member;
  const switchGuests = async (on: boolean) => {
    const { revision } = await harness.context.storage.getSiteLimits();
    await harness.context.storage.setSiteLimits({ values: { guestSignatures: on }, revision: revision + 1 });
  };
  const flag = async (petitionId: string) => (await harness.context.storage.getPetition(petitionId))!.guestSignatures;

  beforeAll(async () => {
    harness = await createHarness();
    await ensureTicketEpochs(harness.context);
    author = await registerMember(harness);
  });
  afterAll(() => harness.close());

  it("follows the signed document: present and true, or absent", async () => {
    const guests = await preparePublish(harness, author, { slug: "com-convidados", guestSignatures: true });
    expect(guests.request.document).toMatchObject({ guestSignatures: true });
    expect(await publishPetition(harness.context, guests.request)).toMatchObject({ ok: true });
    expect(await flag(guests.petition.petitionId)).toBe(true);

    const members = await preparePublish(harness, author, { slug: "so-membros" });
    expect(members.request.document).not.toHaveProperty("guestSignatures");
    expect(await publishPetition(harness.context, members.request)).toMatchObject({ ok: true });
    expect(await flag(members.petition.petitionId)).toBe(false);
  });

  it("a guest document is refused while the switch is off; a members-only one is not", async () => {
    await switchGuests(false);
    try {
      const guests = await preparePublish(harness, author, { slug: "desligado", guestSignatures: true });
      expect(await publishPetition(harness.context, guests.request)).toEqual({ ok: false, error: "guest-disabled" });
      const members = await preparePublish(harness, author, { slug: "desligado-membros" });
      expect(await publishPetition(harness.context, members.request)).toMatchObject({ ok: true });
    } finally {
      await switchGuests(true);
    }
  });

  it("an exact retry of a guest publication still succeeds after the switch is turned off", async () => {
    const prepared = await preparePublish(harness, author, { slug: "repeticao", guestSignatures: true });
    const first = await publishPetition(harness.context, prepared.request);
    expect(first).toMatchObject({ ok: true });
    await switchGuests(false);
    try {
      expect(await publishPetition(harness.context, prepared.request)).toEqual(first);
    } finally {
      await switchGuests(true);
    }
  });
});
