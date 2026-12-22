// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Fresh author assertions change the petition's goals: its goals (milestones), which are outside D.
 * Each change is recorded in public history. ("Goals" is the name on the wire and in the challenge.)
 */
import { canonicalize, lifecycleChallenge, sha256, toHex, utf8 } from "@petitions/crypto";
import { today, type CoreContext } from "../../context.ts";
import { goalsSchema, type Goals } from "../../schemas.ts";
import { err, ok } from "../../result.ts";
import { isErased } from "../../visibility.ts";
import { challengePurpose } from "../../challenge-purpose.ts";
import { issueChallenge } from "../site/challenges.ts";
import { changesFull, signedAuthorAction } from "./author-action.ts";
import { queueTransparencyEntry } from "../site/logs.ts";

const purpose = challengePurpose.goals;
export const requestGoalsNonce = (context: CoreContext, id: string) => issueChallenge(context, purpose(id));

export async function changeGoals(
  context: CoreContext,
  petitionId: string,
  input: Goals,
  nonce: Uint8Array,
  assertion: unknown,
) {
  const parsed = goalsSchema.safeParse(input);
  if (!parsed.success || canonicalize(parsed.data) !== canonicalize(input)) return err("request-invalid" as const);
  const petition = await context.storage.getPetition(petitionId);
  if (!petition) return err("petition-not-found" as const);
  const challenge = await lifecycleChallenge(petitionId, "goals", input, nonce);
  return signedAuthorAction(
    context,
    petition,
    { purpose: purpose(petitionId), nonce, assertion, challenge },
    async (tx, locked, { evidence }) => {
      if (isErased(locked) || locked.state === "draft") return err("transition-not-allowed" as const);
      const milestones = [...new Set(parsed.data.milestones)].sort((a, b) => a - b);
      const next = { milestones };
      if (canonicalize(milestones) !== canonicalize(locked.goals.milestones)) {
        if (await changesFull(tx, petitionId, "goals-changed", today(context))) return err("changes-full" as const);
        const content = canonicalize({ milestones });
        await tx.insertPetitionChange({ petitionId, kind: "goals-changed", day: today(context), content, evidence });
        const contentHash = toHex(await sha256(utf8(content)));
        await queueTransparencyEntry(context, tx, "change", petitionId, {
          form: "hashed",
          change: "goals-changed",
          contentHash,
        });
      }
      await tx.updateGoals(petitionId, next);
      return ok(next);
    },
  );
}
