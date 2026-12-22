// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Pages that are the shell of a page script: create, account, confirm, withdraw and a shared list's recipient. */
import type { Hono } from "hono";
import type { AccountData, BasePageData, CreateData, WithdrawPageData } from "@petitions/rendering";
import { currentLimits, today } from "@petitions/core";
import type { AppEnvironment } from "../../http.ts";
import { documentView } from "../../views/info.ts";
import { confirmView, withdrawConfirmView } from "../../views/signing.ts";
import { receivedListView } from "../../views/author.ts";
import { createView } from "../../views/create.ts";
import { accountView } from "../../views/account.ts";
import type { PageKit } from "./kit.ts";

export function registerAppPages(app: Hono<AppEnvironment>, kit: PageKit): void {
  const { dependencies, context, config, region, render, sharedPageScriptData } = kit;
  app.get("/retirar", (c) =>
    render(c, c.get("t").t("withdraw.title"), withdrawConfirmView(c.get("t")), {
      script: "withdraw",
      data: { ...sharedPageScriptData(c), petitionId: "", slug: "", eligibleGroup: "" } satisfies WithdrawPageData,
    }),
  );

  app.get("/confirmar", (c) =>
    render(c, c.get("t").t("confirm.title"), confirmView(c.get("t"), kit.receivedImage, kit.steps), {
      script: "confirm",
      data: sharedPageScriptData(c) satisfies BasePageData,
    }),
  );

  // Where the site keeps shared lists: a link's recipient page.
  if (context.sharedFiles)
    app.get("/l", (c) =>
      render(c, c.get("t").t("delivery.received.title"), receivedListView(c.get("t")), {
        script: "received-list",
        data: sharedPageScriptData(c) satisfies BasePageData,
      }),
    );

  app.get("/criar", async (c) => {
    const t = c.get("t");
    const guestSignatures = (await currentLimits(context)).values.guestSignatures;
    const undertakingText = region.undertakings[config.undertakingVersion] ?? "";
    return render(
      c,
      t.t("create.title"),
      createView(t, {
        catalog: region.registry.fieldCatalog(),
        defaultFieldIds: region.defaultFieldIds,
        recipients: region.recipients,
        locales: config.site.locales,
        guidePath: region.guidePath,
        undertakingText: documentView(undertakingText).value,
        allowCustomFields: config.fields.allowCustom,
        siteAllowsGuestSignatures: guestSignatures,
        tipImage: kit.tipImage,
        steps: kit.steps,
      }),
      {
        script: "create",
        fields: region.registry.fieldCatalog(),
        aside: false,
        data: {
          ...sharedPageScriptData(c),
          catalog: region.registry.fieldCatalog(),
          recipients: region.recipients,
          undertaking: {
            version: config.undertakingVersion,
            text: undertakingText,
          },
          region: { id: region.id, version: region.version },
          suggestedMilestones: region.suggestedMilestones,
          undertakings: region.undertakings,
          maxOpenDays: config.maxOpenDays,
          today: today(context),
          guestSignatures,
        } satisfies CreateData,
      },
    );
  });

  app.get("/conta", (c) =>
    render(c, c.get("t").t("account.title"), accountView(c.get("t"), dependencies.accountExtensions), {
      aside: false,
      script: "account",
      fields: region.registry.fieldCatalog(),
      data: {
        ...sharedPageScriptData(c),
        catalog: region.registry.fieldCatalog(),
      } satisfies AccountData,
    }),
  );
  app.get("/entrar", (c) => c.redirect("/conta"));
}
