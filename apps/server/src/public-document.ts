// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The public form of a petition document, and the gate on revealing an author's contact. */
import { canonicalize, signedPetitionDocument } from "@petitions/crypto";
import { publicStatus, type PetitionDocument, type PetitionRow } from "@petitions/core";
import type { ServerDependencies } from "./dependencies.ts";
import { errorResponse, postedFromOwnPage, rateLimit, type AppContext } from "./http.ts";
import { workChallenge, workDone } from "./security/form-work.ts";

/**
 * Why a contact reveal is refused (a message key), or undefined to reveal it: the site's own form, within the
 * per-address rate and the day's different authors, with the proof of work this address owes now done.
 */
export async function contactRefusal(c: AppContext, dependencies: ServerDependencies): Promise<string | undefined> {
  if (!postedFromOwnPage(c, dependencies.config.site.origin)) return "error.generic";
  const verdict = rateLimit(c, dependencies, "contact", { target: c.req.path });
  if (!verdict.ok && verdict.error === "daily-limit") return "error.daily-limit";
  const done = await c.req
    .parseBody()
    .then(({ work, counter }) =>
      // A request the limiter already refused does not buy a proof of work's scrypt.
      workDone(dependencies, c.req.path, { challenge: work, counter, verdict, beforeWork: () => verdict.ok }),
    )
    .catch(() => false);
  return verdict.ok && done ? undefined : "error.generic";
}

/** A fresh challenge for the contact form at `action`, at the bits this address would owe for it now. */
export const contactChallenge = (c: AppContext, dependencies: ServerDependencies, action: string) =>
  workChallenge(dependencies, action, rateLimit(c, dependencies, "contact", { target: action, mode: "peek" }));

/** The page a contact form is on: its answer, posted to `<page>/contacto`, shows the same page's links and canonical address. */
export const contactFormPage = (c: AppContext) => c.req.url.replace(/\/contacto(?=\?|$)/, "");

/** `petition` when it is public; otherwise the API's refusal, which says when it was removed. */
export function publicPetitionOrRefusal(c: AppContext, petition: PetitionRow | undefined): PetitionRow | Response {
  const status = publicStatus(petition);
  if (status === "removed") return errorResponse(c, "petition-removed");
  if (!petition || status !== "public") return errorResponse(c, "petition-not-found");
  return petition;
}

/** The signed document as anyone may read it: the contact's opening, kept outside the signature, is left out. */
export function publicDocument(document: PetitionDocument) {
  return { document: canonicalize(signedPetitionDocument(document)) };
}
