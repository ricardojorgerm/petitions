// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Author pages: delivery, author tools, management and public profiles. */
import type { Hono } from "hono";
import { html, type DeliveryData } from "@petitions/rendering";
import { availableTransitions, daysUntilPurge, lifecyclePolicy, isPublicPetition, today } from "@petitions/core";
import type { AppContext, AppEnvironment } from "../../http.ts";
import { contactChallenge, contactFormPage, contactRefusal } from "../../public-document.ts";
import { refusedNotice } from "../../views/form-work.ts";
import { moderatedView } from "../../views/info.ts";
import { authorToolsView, deliveryView, manageShellView, manageView, profileView } from "../../views/author.ts";
import { clientMessages } from "../../client-messages.ts";
import type { PageKit } from "./kit.ts";

export function registerAuthorPages(app: Hono<AppEnvironment>, kit: PageKit): void {
  const {
    dependencies,
    context,
    config,
    render,
    sharedPageScriptData,
    notFound,
    loadAuthorShellPetition,
    revealContact,
  } = kit;
  app.get("/autor/:id/lista", async (c) => {
    const loaded = await loadAuthorShellPetition(c);
    const t = c.get("t");
    if (!loaded) return notFound(c);
    if (loaded.petition.moderation.removedOn)
      return render(c, t.t("moderation.removed.title"), moderatedView(t, "removed", loaded.petition.slug), {
        status: 410,
      });
    const listCount = (await context.storage.listRetrievals(loaded.petition.id)).length;
    return render(
      c,
      t.t("delivery.title", { title: loaded.title }),
      deliveryView(t, {
        title: loaded.title,
        listCount,
        listSharing: context.sharedFiles !== undefined,
      }),
      {
        script: "delivery",
        data: {
          ...sharedPageScriptData(c),
          petitionId: loaded.petition.id,
          slug: loaded.petition.slug,
          today: today(context),
        } satisfies DeliveryData,
      },
    );
  });
  /**
   * The petition page's author tools, fetched by its script only after the author API recognised the viewer,
   * so other visitors never download them. Public markup and messages only: no session reaches this route.
   */
  app.get("/autor/:id/ferramentas", async (c) => {
    const petition = await context.storage.getPetition(c.req.param("id"));
    if (!petition || !isPublicPetition(petition)) return notFound(c);
    const t = c.get("t");
    return c.json({
      html: authorToolsView(t, petition.id).value,
      messages: clientMessages(dependencies, t.locale, "authorTools"),
    });
  });

  app.get("/autor/:id/gerir", async (c) => {
    const loaded = await loadAuthorShellPetition(c);
    const t = c.get("t");
    if (!loaded) return notFound(c);
    const { petition } = loaded;
    // A removed petition's address can repeat the title that was removed, and nothing is left to manage.
    if (loaded.removed)
      return render(c, t.t("manage.title", { title: "" }), manageShellView(t), {
        script: "manage",
        data: { ...sharedPageScriptData(c), petitionId: petition.id },
      });
    return render(
      c,
      t.t("manage.title", { title: loaded.title }),
      manageView(t, {
        title: loaded.title,
        state: petition.state,
        slug: petition.slug,
        petitionId: petition.id,
        daysUntilPurge: daysUntilPurge(petition, today(context), lifecyclePolicy(config)),
        transitions: availableTransitions(petition, today(context), lifecyclePolicy(config)),
      }),
      {
        script: "manage",
        data: { ...sharedPageScriptData(c), petitionId: petition.id },
      },
    );
  });

  /** An author's profile, with a fresh challenge; `refused`, the reason a reveal was refused. */
  const profilePage = async (c: AppContext, refused?: string) => {
    const profile = await context.storage.getProfileByHandle(c.req.param("handle") ?? "");
    if (!profile) return notFound(c);
    const petitions = (await context.storage.listPetitionsByAuthor(profile.accountId)).filter(isPublicPetition);
    const retrievals = await context.storage.countRetrievals(petitions.map((petition) => petition.id));
    return render(
      c,
      profile.displayName,
      html`${refused ? refusedNotice(c.get("t"), refused) : ""}${profileView(
        c.get("t"),
        {
          ...profile,
          contactPath: `/u/${profile.handle}/contacto`,
          contactChallenge: await contactChallenge(c, dependencies, `/u/${profile.handle}/contacto`),
          identity: await dependencies.hook(
            "author identity",
            dependencies
              .resolveAuthorIdentity?.({ accountId: profile.accountId })
              .then((identity) => identity && { ...identity, handle: profile.handle }),
            undefined,
          ),
          handle: profile.handle,
        },
        {
          petitions: petitions.length,
          undertakings: petitions.length,
          retrievals,
        },
        petitions,
      )}`,
      { script: "form-work", currentUrl: contactFormPage(c), ...(refused ? { status: 429 } : {}) },
    );
  };
  app.get("/u/:handle", (c) => profilePage(c));

  app.post("/u/:handle/contacto", async (c) => {
    const refused = await contactRefusal(c, dependencies);
    if (refused) return profilePage(c, refused);
    const profile = await context.storage.getProfileByHandle(c.req.param("handle"));
    if (!profile) return notFound(c);
    return revealContact(
      c,
      { accountId: profile.accountId },
      { contact: profile.contact, person: () => ({ name: profile.displayName, description: profile.bio }) },
    );
  });
}
