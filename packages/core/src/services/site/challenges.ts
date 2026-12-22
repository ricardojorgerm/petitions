// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Single-use server challenges (WebAuthn nonces, withdrawal challenges,
 * export nonces). Only `H(challenge)` is stored, with an expiry of 5 minutes rounded up to the next tick.
 */
import { sha256 } from "@petitions/crypto/primitives";
import type { ChallengePurpose } from "../../challenge-purpose.ts";
import { expiryAfter, type CoreContext } from "../../context.ts";
import { currentLimits } from "./limits.ts";

/** Too many unexpired challenges at once (a flood); the caller answers "busy, try later". */
export class ChallengesFull extends Error {}

/** A new random challenge, of which only the hash is stored; throws `ChallengesFull` when too many are outstanding. */
export async function issueChallenge(
  context: Pick<CoreContext, "storage" | "clock" | "random" | "config" | "regionPack" | "settings">,
  purpose: ChallengePurpose,
): Promise<Uint8Array> {
  const challenge = context.random.bytes(32);
  const now = context.clock.now();
  const stored = await context.storage.insertChallenge(
    {
      challengeHash: await sha256(challenge),
      purpose,
      expiresAt: expiryAfter(context, context.config.windows.challengeMinutes),
    },
    now,
    (await currentLimits(context)).values.maxOutstandingChallenges,
  );
  if (!stored) throw new ChallengesFull("challenge ceiling reached");
  return challenge;
}

export async function consumeChallenge(
  context: { storage: Pick<CoreContext["storage"], "consumeChallenge">; clock: CoreContext["clock"] },
  challenge: Uint8Array,
  purpose: ChallengePurpose,
): Promise<boolean> {
  return context.storage.consumeChallenge(await sha256(challenge), purpose, context.clock.now());
}
