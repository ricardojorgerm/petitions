// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** A petition's public addresses: its page, document, signing, withdrawal and author contact. */
import type { Hono } from "hono";
import {
  fitTitle,
  petitionView,
  activityPanel,
  updatesView,
  html,
  type AuthorIdentity,
  type SignPageData,
  type WithdrawPageData,
} from "@petitions/rendering";
import { downloadedQr, sharingControls } from "../../views/share.ts";
import { tourLink } from "../../views/tour.ts";
import { toHex } from "@petitions/crypto/primitives";
import {
  canWithdraw,
  currentLimits,
  lifecyclePolicy,
  parsePublishEvidence,
  publicStatus,
  signingOpen,
  textLocaleFor,
  today,
  withdrawalsAcceptedUntil,
  type PetitionDocument,
} from "@petitions/core";
import { errorResponse, NO_INDEX, type AppContext, type AppEnvironment } from "../../http.ts";
import {
  contactChallenge,
  contactFormPage,
  contactRefusal,
  publicDocument,
  publicPetitionOrRefusal,
} from "../../public-document.ts";
import { contactView, type PublicIdentity } from "../../views/contact.ts";
import { refusedNotice } from "../../views/form-work.ts";
import { messageView } from "../../views/info.ts";
import { statusRegion } from "../../views/layout.ts";
import { signView, withdrawView } from "../../views/signing.ts";
import { clientMessages } from "../../client-messages.ts";
import { loadPetition, buildPetitionViewModel } from "./petition-model.ts";
import type { PageKit } from "./kit.ts";
import type { ShareCards } from "./share-card.ts";

/** The text language the address asks for (`?text=`), when the petition has its text in it. */
function askedText(c: AppContext, document: PetitionDocument): string | undefined {
  const asked = c.req.query("text");
  if (asked === undefined) return undefined;
  return asked === document.locale || Object.hasOwn(document.translations, asked) ? asked : undefined;
}

/** A petition's author as its pages show them: a verified identity's name, or the details the petition gives. */
const authorPerson = (identity: AuthorIdentity | undefined, document: PetitionDocument): PublicIdentity =>
  identity?.status === "verified"
    ? { name: identity.name, description: "" }
    : { name: document.authorDetails.name, description: document.authorDetails.description };

export function registerPetitionPage(app: Hono<AppEnvironment>, kit: PageKit, cards: ShareCards): void {
  const { dependencies, config, render, resolvePublicPetitionPage, siteBrand } = kit;
  const { cardInput, socialDescription, cardUrl } = cards;
  app.get("/:slug", async (c) => {
    const page = await resolvePublicPetitionPage(c);
    if (page instanceof Response) return page;
    const { loaded } = page;
    const [model, limits] = await Promise.all([
      buildPetitionViewModel(dependencies, loaded.petition, loaded.document),
      currentLimits(dependencies.context),
    ]);
    const card = await cardInput(loaded, c.get("t").locale, model);
    const textLanguages = [loaded.document.locale, ...Object.keys(loaded.document.translations)];
    // The website language switch decides when it covers every text language; a stale ?text= is ignored.
    const siteChoosesText = textLanguages.every((l) => config.site.locales.includes(l));
    model.siteLocales = config.site.locales;
    model.textLocale =
      (siteChoosesText ? undefined : askedText(c, loaded.document)) ??
      textLocaleFor(loaded.document, c.get("t").locale);
    return render(
      c,
      loaded.document.title,
      html`<div
          id="author-tools"
          data-tools="/autor/${loaded.petition.id}/ferramentas?lang=${c.get("t").locale}"
          hidden
        ></div>
        ${petitionView(
          c.get("t"),
          model,
          () =>
            html`${activityPanel(c.get("t"), model, c.req.query("dias") === "7" ? 7 : 30)}
            ${updatesView(c.get("t"), model)}`,
          html`<div class="petition-sharing">
            ${sharingControls(
              c.get("t"),
              { url: `${config.site.origin}/${loaded.petition.slug}`, title: loaded.document.title },
              downloadedQr(c.get("t"), loaded.petition.slug),
            )}
            ${statusRegion()}
          </div>`,
          tourLink(c.get("t"), kit.tipImage),
        )}`,
      {
        script: "share",
        data: {
          locale: c.get("t").locale,
          rpId: config.site.rpId,
          petitionId: loaded.petition.id,
          sharePdf: dependencies.assets.entries["share-pdf-worker"],
          messages: clientMessages(dependencies, c.get("t").locale, "petition"),
          ...(siteBrand && { brand: siteBrand }),
        },
        description: loaded.document.summary,
        tour: { guest: limits.values.guestSignatures, firstVisit: false },
        social: {
          url: `${config.site.origin}/${loaded.petition.slug}`,
          // The card in this page's language, so an English page shares an English card.
          image: cardUrl(loaded, c.get("t").locale, card),
          // A full sentence: Petição «title»: 19 de 25 assinaturas.
          imageAlt: c.get("t").t("card.alt", {
            title: fitTitle(loaded.document.title, 80),
            count: card.text.count ?? "",
          }),
          title: loaded.document.title,
          description: await socialDescription(loaded, c.get("t").locale, loaded.document.summary, card),
        },
        ownReport: true,
      },
    );
  });
}

export function registerPetitionActions(app: Hono<AppEnvironment>, kit: PageKit): void {
  const {
    dependencies,
    context,
    config,
    render,
    sharedPageScriptData,
    resolvePublicPetitionPage,
    revealContact,
    authorName,
  } = kit;
  app.get("/:slug/documento.json", async (c) => {
    const petition = publicPetitionOrRefusal(c, await context.storage.getPetitionBySlug(c.req.param("slug")));
    if (petition instanceof Response) return petition;
    const loaded = await loadPetition(dependencies, petition);
    if (!loaded) return errorResponse(c, "petition-not-found");
    return c.json({
      petitionId: loaded.petition.id,
      slug: loaded.petition.slug,
      ...publicDocument(loaded.document),
      versionHash: toHex(loaded.version.versionHash),
      publishEvidence: parsePublishEvidence(loaded.version),
      state: loaded.petition.state,
    });
  });

  app.get("/:slug/assinar", async (c) => {
    const page = await resolvePublicPetitionPage(c);
    if (page instanceof Response) return page;
    const { loaded } = page;
    const t = c.get("t");
    if (!signingOpen(loaded.petition, today(context)))
      return render(
        c,
        loaded.document.title,
        messageView(
          t,
          loaded.document.title,
          loaded.petition.moderation.signaturesBlocked ? t.t("moderation.blocked") : t.t("petition.notSignable"),
        ),
      );
    // Guests sign where the signed document accepts them and the administrator has not switched it off.
    const guest = loaded.petition.guestSignatures && (await currentLimits(context)).values.guestSignatures;
    const textLocale = askedText(c, loaded.document) ?? t.locale;
    return render(
      c,
      t.t("sign.title", { title: loaded.document.title }),
      signView(
        t,
        loaded.document,
        loaded.petition.slug,
        await authorName(loaded.petition, t),
        config.site.origin,
        guest,
        textLocale,
        kit.receivedImage,
        kit.steps,
      ),
      {
        script: "sign",
        fields: loaded.document.signerFields,
        ownReport: true,
        data: {
          ...sharedPageScriptData(c),
          petitionId: loaded.petition.id,
          slug: loaded.petition.slug,
          title: loaded.document.title,
          textLocale,
          fields: loaded.document.signerFields,
          eligibleGroup: loaded.document.eligibleGroup,
          guest,
          withdrawalsUntil: withdrawalsAcceptedUntil(loaded.petition, lifecyclePolicy(config)),
        } satisfies SignPageData,
      },
    );
  });

  app.get("/:slug/retirar", async (c) => {
    // Withdrawals stay open while a petition is hidden; its text, which public reads do not get, is not needed.
    const found = await context.storage.getPetitionBySlug(c.req.param("slug"));
    const hidden = found !== undefined && publicStatus(found) === "hidden";
    const page = hidden ? undefined : await resolvePublicPetitionPage(c);
    if (page instanceof Response) return page;
    const petition = page?.loaded.petition ?? found!;
    if (!canWithdraw(petition)) return kit.erasedPage(c, petition);
    if (hidden) c.header("x-robots-tag", NO_INDEX);
    return render(
      c,
      c.get("t").t("withdraw.title"),
      withdrawView(c.get("t"), page?.loaded.document, petition.slug, petition.guestSignatures),
      {
        script: "withdraw",
        ownReport: true,
        data: {
          ...sharedPageScriptData(c),
          petitionId: petition.id,
          slug: petition.slug,
          eligibleGroup: petition.eligibleGroup,
          // Guests withdraw whatever the administrator's switch says: it stops new signatures only.
          guest: petition.guestSignatures,
        } satisfies WithdrawPageData,
      },
    );
  });

  /** The author's page, with a fresh challenge; `refused`, the reason a reveal was refused. */
  const authorPage = async (c: AppContext, refused?: string) => {
    const page = await resolvePublicPetitionPage(c);
    if (page instanceof Response) return page;
    const { loaded } = page;
    const identity = await dependencies.hook(
      "author identity",
      dependencies.resolveAuthorIdentity?.({
        accountId: loaded.petition.authorAccountId,
        petitionId: loaded.petition.id,
      }),
      undefined,
    );
    const person = authorPerson(identity, loaded.document);
    const action = `/${loaded.petition.slug}/autor/contacto`;
    const challenge = await contactChallenge(c, dependencies, action);
    return render(
      c,
      person.name,
      html`${refused ? refusedNotice(c.get("t"), refused) : ""}${contactView(c.get("t"), person, identity, { revealPath: action, challenge })}`,
      { script: "form-work", currentUrl: contactFormPage(c), ...(refused ? { status: 429 } : {}) },
    );
  };
  app.get("/:slug/autor", (c) => authorPage(c));

  app.post("/:slug/autor/contacto", async (c) => {
    const refused = await contactRefusal(c, dependencies);
    if (refused) return authorPage(c, refused);
    const page = await resolvePublicPetitionPage(c);
    if (page instanceof Response) return page;
    const { petition, document } = page.loaded;
    return revealContact(
      c,
      { accountId: petition.authorAccountId, petitionId: petition.id },
      { contact: document.contactOpening?.contact, person: (identity) => authorPerson(identity, document) },
    );
  });
}
