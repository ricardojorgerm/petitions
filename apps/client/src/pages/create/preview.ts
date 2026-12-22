// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { byId, element, replaceWithMarkup } from "../../lib/site/dom.ts";
import { socialCardSvg } from "@petitions/rendering";
import { data, t, session, editor } from "./context.ts";
import { buildDocument, milestones, previewMarkup } from "./document.ts";
import { collectDraftFromForm } from "./draft-form.ts";

export async function renderPagePreview(): Promise<void> {
  if (!editor.draft || !session.unlocked) return;
  const draftValues = collectDraftFromForm();
  const page = byId("live-preview-page");
  if (!draftValues.title.trim() && !draftValues.sections.some((section) => section.body.trim())) {
    page.replaceChildren(element("p", { class: "muted" }, t.t("create.livePreview.empty")));
  } else {
    const built = await buildDocument(draftValues);
    replaceWithMarkup(page, previewMarkup(draftValues, built));
  }
  const host = new URL(data.origin).host;
  const goal = milestones(draftValues).find((value) => value > 0);
  byId("live-preview-card").innerHTML = socialCardSvg(
    {
      title: draftValues.title || t.t("create.livePreview.titlePlaceholder"),
      siteName: document.querySelector(".site-header .brand")?.textContent?.trim() ?? host,
      host,
      path: draftValues.slug ? `/${draftValues.slug}` : "",
      received: 0,
      ...(goal ? { goal } : {}),
      author: {
        name: session.profile?.displayName ?? t.t("create.livePreview.author"),
        verified: session.identity?.status === "verified",
      },
      text: {
        hero: goal ? `0 / ${t.number(goal)}` : t.number(0),
        heroLabel: t.t("card.signatures"),
        by: t.t("petition.by"),
        cta: t.t("card.cta"),
        urgency: "",
      },
    },
    "wide",
    data.brand,
  );
}
