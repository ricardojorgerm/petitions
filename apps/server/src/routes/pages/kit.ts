// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** What every page route shares: the layout, the page script's data, and the not-found and visibility answers. */
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createHash } from "node:crypto";
import { extname } from "node:path";
import {
  isPublicPetition,
  storedDocument,
  publicStatus,
  isPetitionSlug,
  type FieldDefinition,
  type PetitionRow,
  type Translator,
} from "@petitions/core";
import { html, type AuthorIdentity, type SafeHtml } from "@petitions/rendering";
import { sriHash } from "../../build/sri.ts";
import type { ServerDependencies } from "../../dependencies.ts";
import { rateLimit, type AppContext, type ErrorPage } from "../../http.ts";
import { contactFormPage } from "../../public-document.ts";
import { brandImages, layout, type LayoutInput, type PageBrand } from "../../views/layout.ts";
import { brandCss } from "../../brand-css.ts";
import { stepBars } from "../../views/steps.ts";
import { drawnBrand, pagePictures, servedBrandFiles } from "../../brand-files.ts";
import { contactView, type PublicIdentity } from "../../views/contact.ts";
import { messageView, moderatedView } from "../../views/info.ts";
import { passkeyHelp } from "../../views/passkey-help.ts";
import { pageCapabilities, type PageScript } from "@petitions/core/bundles";
import { clientMessages } from "../../client-messages.ts";
import { loadPetition, type LoadedPetition } from "./petition-model.ts";

const BRAND_FILE_TYPES: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ttf": "font/ttf",
};

export function createPageKit(dependencies: ServerDependencies) {
  const { context, config, region } = dependencies;

  const { brand } = dependencies;
  const served = servedBrandFiles(brand);
  /** A brand file's address, named by its content like the stylesheets, so a cached copy is never another's. */
  const brandFiles: Record<string, { content: string | Uint8Array; type: string; version: string }> =
    Object.fromEntries(
      Object.entries(served).map(([name, content]) => {
        const version = createHash("sha256").update(content).digest("base64url").slice(0, 22);
        return [name, { content, type: BRAND_FILE_TYPES[extname(name)]!, version }];
      }),
    );
  const brandFile = (name: string) => `/${name}?v=${brandFiles[name]!.version}`;
  /** What page scripts draw the brand with: the images' PNGs, the font files and the colours. */
  const drawn = drawnBrand(brand, brandFile);
  const siteBrand = Object.keys(drawn).length ? drawn : undefined;
  const pageBrand: PageBrand = { ...pagePictures(brand, brandFile), ownIcon: Boolean(brand.logo ?? brand.icon) };
  /** Decorative images for a view to place, or nothing. */
  const receivedImage = brandImages(pageBrand.receivedImage, "received-image");
  const tipImage = brandImages(pageBrand.tipImage, "tip-image");
  const textIcon = brandImages(pageBrand.icon, "text-icon");
  /** A language's messages that hold the site's small image. */
  const iconTexts = (locale: string) => ({ image: textIcon, marked: dependencies.text[locale]?.marked ?? {} });
  const css = brandCss(brand, drawn, config.site, pageBrand.skyImage) || undefined;
  const siteCard = brand.siteCard && `${config.site.origin}${brandFile("site-card.png")}`;
  const steps = stepBars(config.site.stepStyle);
  // Addressed by its hash, like the main stylesheet: a browser holding last hour's copy under the same
  // address would fail the integrity check after the colours change, and show none.
  const brandIntegrity = css && sriHash(css);
  if (css) brandFiles["brand.css"] = { content: css, type: "text/css; charset=utf-8", version: brandIntegrity! };
  const brandStylesheet = brandIntegrity
    ? { file: `brand.css?v=${encodeURIComponent(brandIntegrity)}`, integrity: brandIntegrity }
    : undefined;

  /** The built assets of the optional scripts a page names, by the id of the template that names each. */
  const optionalScripts = (entries: readonly string[]) =>
    Object.fromEntries(
      entries.flatMap((entry) => {
        const asset = dependencies.assets.entries[entry];
        // A site without modules never has a signed-in browser ask for their code.
        if (entry === "extensions" && !dependencies.pageExtensions?.length) return [];
        return asset ? [[`${entry}-script`, asset]] : [];
      }),
    );

  /** A finished page in the language of `t`, whose links keep to `url`. */
  const draw = (
    t: Translator,
    url: string,
    title: string,
    body: SafeHtml,
    options: {
      demo?: boolean;
      script?: PageScript;
      /** The fields the page may draw: their area pickers and address boxes are scripts it loads. */
      fields?: readonly FieldDefinition[];
      data?: unknown;
      description?: string;
      explorePage?: boolean;
      aside?: boolean;
      social?: LayoutInput["social"];
      /** The page offers its own report action for its petition (layout.ts). */
      ownReport?: boolean;
      tour?: LayoutInput["tour"];
    } = {},
  ) => {
    const capabilities = pageCapabilities(options.script);
    const content = capabilities.passkeyHelp ? html`${body}${passkeyHelp(t)}` : body;
    const page = layout({
      t,
      title,
      body: content,
      currentUrl: url,
      script: options.script ? dependencies.assets.entries[options.script] : undefined,
      optionalScripts: optionalScripts([
        ...(capabilities.loads ?? []),
        ...(options.fields?.some((field) => field.area) ? ["area-picker"] : []),
        ...(options.fields?.some((field) => field.address) ? ["address-block"] : []),
        // The tour's sealed sample, which theme.js plays as the tour opens.
        ...(options.tour ? ["tour"] : []),
        // The proof of work's solver, for any page whose API request asks for one (lib/site/work.ts).
        "form-work",
      ]),
      themeScript: dependencies.assets.entries["theme"],
      data: options.data,
      ...(options.description ? { description: options.description } : {}),
      ...(options.social
        ? { social: options.social }
        : siteCard && {
            social: {
              url: config.site.origin + new URL(url).pathname,
              image: siteCard,
              imageAlt: t.t("site.name"),
              title: options.explorePage ? t.t("site.tagline") : title,
              description: options.description ?? t.t("meta.description"),
            },
          }),
      brandStylesheet,
      brand: pageBrand,
      iconTexts: iconTexts(t.locale),
      ...(brand.colours && { colours: brand.colours.drawn }),
      ...(options.ownReport ? { ownReport: true } : {}),
      styleIntegrity: dependencies.assets.style,
      ...(options.explorePage ? { explorePage: true } : {}),
      ...(options.aside ? { aside: true } : {}),
      ...(options.tour && { tour: options.tour }),
      ...(config.site.sourceUrl ? { sourceUrl: config.site.sourceUrl } : {}),
      brandLocale: config.site.defaultLocale,
      locales: config.site.locales,
      ...(config.site.menuLocales ? { menuLocales: config.site.menuLocales } : {}),
      ...(options.demo ? { demo: true } : {}),
    });
    return page.value;
  };
  const render = (
    c: AppContext,
    title: string,
    body: SafeHtml,
    options: Parameters<typeof draw>[4] & {
      /** The address the page's language links and canonical link name, where it is not the request's. */
      currentUrl?: string;
      status?: ContentfulStatusCode;
    } = {},
  ) => {
    const t: Translator = c.get("t");
    const content = dependencies.provisionalCounts?.()
      ? html`<p class="notice">${t.t("publication.provisionalCounts")}</p>
          ${body}`
      : body;
    const demo = c.get("demoNotice");
    return c.html(
      draw(t, options.currentUrl ?? c.req.url, title, content, { ...options, demo }),
      options.status ?? 200,
    );
  };
  const errorPages = new Map<string, string>();
  /** An error's page, drawn once in each language: its first sentence is the title. */
  const errorPage: ErrorPage = (t, message) => {
    const key = `${t.locale} ${message}`;
    let page = errorPages.get(key);
    if (!page) {
      const [, title = message, rest = ""] = /^(.+?[.?!])\s+(.+)$/s.exec(message) ?? [];
      page = draw(t, `${config.site.origin}/`, title, messageView(t, title, rest));
      errorPages.set(key, page);
    }
    return page;
  };
  /**
   * The levels of each area catalog the region's fields use, for the browser's pickers: the names come from the
   * site's catalog file, and what the levels are is the region pack's to say.
   */
  const areaCatalogs = Object.fromEntries(
    [...new Set(region.registry.fieldCatalog().flatMap((field) => (field.area ? [field.area.catalog] : [])))].flatMap(
      (id) => {
        const catalog = region.registry.areaCatalog?.(id);
        return catalog ? [[id, { levels: catalog.levels, targetKey: catalog.targetKey }]] : [];
      },
    ),
  );
  /**
   * The data every page script reads. The settings are the context's the page reads through (the public one,
   * when there is one): the floor and the slot length of the cutoff the page shows.
   */
  const sharedPageScriptData = (c: AppContext) => {
    const settings = context.settings();
    return {
      areaCatalogs,
      addressParts: region.registry.addressParts?.(),
      origin: config.site.origin,
      sharePdf: dependencies.assets.entries["share-pdf-worker"],
      offline: dependencies.assets.entries["editor-offline"]?.file,
      rpId: config.site.rpId,
      locale: c.get("t").locale,
      messages: clientMessages(dependencies, c.get("t").locale),
      treeDepth: config.treeDepth,
      anonymityFloor: settings.anonymityFloor,
      artifacts: {
        wasm: `/static/build/${dependencies.assets.entries["semaphore-wasm"]?.file ?? `../semaphore/semaphore-${config.treeDepth}.wasm`}`,
        zkey: `/static/build/${dependencies.assets.entries["semaphore-zkey"]?.file ?? `../semaphore/semaphore-${config.treeDepth}.zkey`}`,
      },
      prover: dependencies.assets.entries["prover-worker"] ?? null,
      renderer: dependencies.assets.entries["render-worker"] ?? null,
      signer: dependencies.assets.entries["signing-worker"] ?? null,
      layeredKeys: dependencies.assets.entries["layered-keys-worker"] ?? null,
      downloadWorker: dependencies.assets.entries["download-worker"]?.file ?? null,

      submitDelaySeconds: config.windows.submitDelaySeconds,
      identifiedWindowHours: config.windows.identifiedWindowHours,
      publicSlotMinutes: settings.slotMinutes,
      ticketSlots: settings.ticketSlotsPerAccount,
      pendingSignatureHours: config.windows.pendingSignatureHours,
      ticketsPerDevice: settings.ticketsPerDevicePerWeek,
      ...(siteBrand && { brand: siteBrand }),
    };
  };
  const notFound = (c: AppContext) =>
    render(
      c,
      c.get("t").t("petition.notFound"),
      messageView(c.get("t"), c.get("t").t("petition.notFound"), c.get("t").t("petition.notFound.help")),
      { status: 404 },
    );
  /** What a page on a petition's signatures says once they are erased (`isErased`). */
  const erasedPage = (c: AppContext, { moderation, slug }: PetitionRow) => {
    const t = c.get("t");
    const title = t.t(moderation.removedOn ? "moderation.removed.title" : "petition.state.purged");
    const body = moderation.removedOn
      ? moderatedView(t, "removed", slug)
      : messageView(t, title, t.t("petition.purged"));
    return render(c, title, body, { status: 410 });
  };
  /**
   * Loads a petition for one of its public addresses. Anything not public answers by the visibility rule:
   * a draft or unknown slug is not found; a hidden petition says it is under review (404); a removed one
   * says the site removed it (410).
   */
  const resolvePublicPetitionPage = async (c: AppContext): Promise<{ loaded: LoadedPetition } | Response> => {
    const t = c.get("t");
    const slug = c.req.param("slug") ?? "";
    if (!isPetitionSlug(slug)) return notFound(c);
    const petition = await context.storage.getPetitionBySlug(slug);
    const status = publicStatus(petition);
    if (!petition || status === "unpublished") return notFound(c);
    if (status === "removed") return erasedPage(c, petition);
    if (status === "hidden")
      return render(c, t.t("moderation.hidden.title"), moderatedView(t, "hidden", slug), { status: 404 });
    const loaded = await loadPetition(dependencies, petition);
    return loaded ? { loaded } : notFound(c);
  };

  const authorName = async (petition: PetitionRow, t: Translator) => {
    return (
      (await context.storage
        .getPetitionVersion(petition.id)
        .then((version) => storedDocument(version)?.authorDetails.name)) ??
      t.t("petition.authorAnonymous", {
        id: petition.authorAccountId.slice(0, 8),
      })
    );
  };

  /**
   * The author pages carry only public data: the session cookie never comes with a page, so the server
   * cannot tell who the author is here. Their scripts fetch the rest through the author API, which checks.
   * A petition that is not public shows no title until then, and a removed one nothing but its id.
   */
  const loadAuthorShellPetition = async (c: AppContext) => {
    const petition = await context.storage.getPetition(c.req.param("id") ?? "");
    if (!petition || petition.state === "draft") return undefined;
    return {
      petition,
      removed: publicStatus(petition) === "removed",
      title: isPublicPetition(petition) ? petition.title : "",
    };
  };
  /**
   * Once the contact form's checks passed: a verified author's contact from the identity module, else `own.contact`;
   * not found when the module fails or there is none. Counted as the address's success, and never indexed.
   */
  const revealContact = async (
    c: AppContext,
    identityInput: { accountId: string; petitionId?: string },
    own: { contact: string | undefined; person: (identity: AuthorIdentity | undefined) => PublicIdentity },
  ) => {
    const identity = await dependencies.hook(
      "author identity",
      dependencies.resolveAuthorIdentity?.(identityInput),
      null,
    );
    if (identity === null) return notFound(c);
    const contact =
      identity?.status === "verified"
        ? await dependencies.hook("author contact", dependencies.resolveAuthorContact?.(identityInput), undefined)
        : own.contact;
    if (!contact) return notFound(c);
    rateLimit(c, dependencies, "contact", { target: c.req.path, mode: "done" });
    const person = own.person(identity);
    return render(c, person.name, contactView(c.get("t"), person, identity, { contact }), {
      currentUrl: contactFormPage(c),
    });
  };
  return {
    dependencies,
    context,
    config,
    region,
    brandFiles,
    siteBrand,
    receivedImage,
    tipImage,
    iconTexts,
    steps,
    render,
    errorPage,
    sharedPageScriptData,
    notFound,
    erasedPage,
    resolvePublicPetitionPage,
    authorName,
    loadAuthorShellPetition,
    revealContact,
  };
}

export type PageKit = ReturnType<typeof createPageKit>;
