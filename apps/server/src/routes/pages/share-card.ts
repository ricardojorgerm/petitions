// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The share card and link-preview text for a petition, in one language. */
import { goals } from "@petitions/core/goals";
import { type SocialCardInput, closesText, type PetitionViewModel, identityName } from "@petitions/rendering";
import { createHash } from "node:crypto";
import { createTranslator, documentText, signingStanding, today } from "@petitions/core";
import { buildPetitionViewModel, type LoadedPetition } from "./petition-model.ts";
import type { PageKit } from "./kit.ts";

export function createShareCards(kit: PageKit) {
  const { dependencies, context, config } = kit;
  /** The share card's content for one language: only what the public page already shows. */
  const cardInput = async (
    loaded: LoadedPetition,
    locale: string,
    preloadedModel?: PetitionViewModel,
  ): Promise<SocialCardInput> => {
    const { petition, document } = loaded;
    const t = createTranslator(
      locale,
      dependencies.locales[locale] ?? dependencies.locales[config.site.defaultLocale] ?? {},
    );
    const model = preloadedModel ?? (await buildPetitionViewModel(dependencies, petition, document));
    const receivedCount = model.counts.received;
    const { next, previous } = goals(petition.goals.milestones, receivedCount);
    const text = documentText(document, locale);
    const standing = signingStanding(petition, today(context));
    const name = identityName(document.authorDetails.name);
    const closed = standing.kind !== "open";
    const shownGoal = next ?? previous.at(-1);
    const countText = next
      ? `${t.number(receivedCount)} ${t.t("petition.ofGoal", { target: next })}`
      : t.t(receivedCount === 1 ? "petition.received.one" : "petition.received", { count: receivedCount });
    const ended =
      petition.state !== "open"
        ? (petition.closedOn ?? (standing.daysLeft < 0 ? petition.closesOn : undefined))
        : undefined;
    return {
      title: text.title,
      summary: text.summary,
      siteName: t.t("site.name"),
      host: new URL(config.site.origin).host,
      path: `/${petition.slug}`,
      received: receivedCount,
      closed,
      ...(shownGoal ? { goal: shownGoal } : {}),
      ...(name ? { author: { name, verified: model.author.identity?.status === "verified" } } : {}),
      text: {
        // The pill: "Até 4 jan 2027" while open (the urgency takes its place in the last week), or when it closed.
        tag:
          standing.kind === "blocked"
            ? t.t("home.status.blocked")
            : closed
              ? t.t("card.closedOn", { day: t.day(ended ?? petition.closesOn) }).replace(
                  // The year only when it is not this year's.
                  (ended ?? petition.closesOn).slice(0, 4) === today(context).slice(0, 4) ? / \d{4}$/ : /$^/,
                  "",
                )
              : t.t("card.until", { day: t.day(standing.endsOn) }),
        // Open with a goal: "19 / 25 assinaturas · faltam 6". Closed: "30 assinaturas · meta de 25 atingida".
        hero: !closed && next ? `${t.number(receivedCount)} / ${t.number(next)}` : t.number(receivedCount),
        heroLabel: [
          t.t(receivedCount === 1 && (closed || !next) ? "home.signatures.one" : "home.signatures"),
          !closed && next
            ? t.t(next - receivedCount === 1 ? "card.left.one" : "card.left", { count: next - receivedCount })
            : shownGoal
              ? t.t(receivedCount >= shownGoal ? "card.goalMet" : "card.goalOf", { goal: t.number(shownGoal) })
              : "",
        ]
          .filter(Boolean)
          .join(" · "),
        count: countText,
        // The flyer's deadline: "Assine até 4 jan 2027".
        ...(closed ? {} : { deadline: t.t("card.ctaUntil", { day: t.day(standing.endsOn) }) }),
        by: t.t("petition.by"),
        cta: t.t(closed ? "card.cta.closed" : "card.cta"),
        urgency: standing.soon ? closesText(t, standing.daysLeft) : "",
      },
    };
  };
  const socialDescription = async (
    loaded: LoadedPetition,
    locale: string,
    summary: string,
    knownCard?: SocialCardInput,
  ) => {
    const card = knownCard ?? (await cardInput(loaded, locale));
    // "19 de 25 assinaturas, faltam 6" (the same words as the share message).
    const left = !card.closed && card.goal && card.received !== undefined ? card.goal - card.received : 0;
    const t = createTranslator(
      locale,
      dependencies.locales[locale] ?? dependencies.locales[config.site.defaultLocale] ?? {},
    );
    const remaining = left > 0 ? t.t(left === 1 ? "share.remaining.one" : "share.remaining", { count: left }) : "";
    const progress = `${card.text.count ?? ""}${remaining}`;
    return progress ? `${progress}. ${summary}` : summary;
  };
  /**
   * The card's address for one language. `v` is a digest of everything the card draws (the count, the text, and
   * whether signing is blocked, closed or closing soon), so chat apps fetch a fresh image when any of it changes.
   */
  const cardUrl = (loaded: LoadedPetition, locale: string, card: SocialCardInput) =>
    `${config.site.origin}/${loaded.petition.slug}/partilhar/preview.png?lang=${encodeURIComponent(locale)}&v=${createHash("sha256").update(JSON.stringify(card)).digest("base64url").slice(0, 12)}`;
  return { cardInput, socialDescription, cardUrl };
}

export type ShareCards = ReturnType<typeof createShareCards>;
