// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Fresh author assertions publish public statements; removal redacts copies and retains hash evidence. */
import { canonicalize, lifecycleChallenge, sha256, toHex, utf8 } from "@petitions/crypto";
import { z } from "zod";
import { today, type CoreContext } from "../../context.ts";
import { parseChangeObject } from "../../change-content.ts";
import { err, ok } from "../../result.ts";
import { isErased } from "../../visibility.ts";
import { isUpdateAction, type UpdateAction } from "../../petition-updates.ts";
import { multiLine, singleLine } from "../../schemas.ts";
import { challengePurpose } from "../../challenge-purpose.ts";
import { issueChallenge } from "../site/challenges.ts";
import { changesFull, signedAuthorAction } from "./author-action.ts";
import { queueTransparencyEntry } from "../site/logs.ts";

const purpose = challengePurpose.petitionUpdate;
/**
 * A statement's text as the site accepts it: no control character but the body's tabs and line breaks. Checked
 * here and not in `isUpdateAction`, which the browser's bundle shares.
 */
const statementText = z.object({ title: singleLine, body: multiLine, evidenceUrl: singleLine });
export const requestPetitionUpdateNonce = (context: CoreContext, id: string) => issueChallenge(context, purpose(id));

export async function changePetitionUpdate(
  context: CoreContext,
  petitionId: string,
  input: UpdateAction,
  nonce: Uint8Array,
  assertion: unknown,
) {
  // Validate without normalising the signed payload: content must match what the authenticator bound.
  if (!isUpdateAction(input) || (input.kind === "publish-update" && !statementText.safeParse(input.update).success))
    return err("request-invalid" as const);
  const statement = input.kind === "publish-update" ? canonicalize(input.update) : undefined;
  const petition = await context.storage.getPetition(petitionId);
  if (!petition) return err("petition-not-found" as const);
  const challenge = await lifecycleChallenge(petitionId, "petition-update", input, nonce);
  return signedAuthorAction(
    context,
    petition,
    {
      purpose: purpose(petitionId),
      nonce,
      assertion,
      challenge,
      // The site removes an update through the same request, signed by the administrator.
      administratorMaySign: input.kind === "remove-update",
    },
    async (tx, locked, { evidence, role }) => {
      if (isErased(locked) || locked.state === "draft") return err("transition-not-allowed" as const);
      let kind: string;
      let content: string;
      if (input.kind === "publish-update") {
        if (locked.moderation.hidden) return err("transition-not-allowed" as const);
        if (await changesFull(tx, petitionId, "petition-update", today(context))) return err("changes-full" as const);
        kind = "petition-update";
        content = statement!;
      } else {
        const history = await tx.listPetitionChanges(petitionId);
        const target = history.find((row) => row.seq === input.seq && row.kind === "petition-update");
        if (!target || parseChangeObject(target.content)?.["redacted"] === true) return err("request-invalid" as const);
        await tx.redactPetitionUpdate(petitionId, input.seq);
        kind = "update-removed";
        content = canonicalize({ seq: input.seq, by: role === "administrator" ? "site" : "author" });
      }
      await tx.insertPetitionChange({
        petitionId,
        kind,
        day: today(context),
        content,
        evidence,
      });
      // Never put the statement or evidence URL in the immutable transparency log.
      const contentHash = toHex(await sha256(utf8(content)));
      await queueTransparencyEntry(context, tx, "change", petitionId, { form: "hashed", change: kind, contentHash });
      return ok(undefined);
    },
  );
}
