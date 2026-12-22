// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Which translation strings travel to a page's script, and which stay on the server. */
import type { Messages, PetitionDocument } from "@petitions/core";
import type { ServerDependencies } from "../../dependencies.ts";

const PAGE_PREFIXES = [
  "sign.",
  "author.",
  "auth.",
  "error.",
  "field.",
  "fields.",
  "pt.",
  "recovery.",
  "account.",
  "create.",
  "card.",
  "delivery.",
  "confirm.",
  "withdraw.",
  "petition.",
  "manage.",
  "site.",
  "common.",
  "help.",
  "share.",
  "thanks.",
  "updates.",
  "authorTools.",
  "nav.",
  "moderation.",
  "history.moderation.",
];

/** The strings each script receives: those under its `prefixes`, and its single `keys`. */
const MESSAGE_SETS = {
  /** Every page script. */
  page: { prefixes: PAGE_PREFIXES },
  report: { prefixes: [...PAGE_PREFIXES, "report."] },
  /** The public petition page's sharing script, listed key by key to keep that page under its size budget. */
  petition: {
    keys: [
      "share.copied",
      "share.copyManual",
      "share.neutral",
      "share.supported",
      "share.flyerPreparing",
      "share.flyerScan",
      "share.cardPreview",
      "share.assetError",
      "sign.tryAgain",
      "share.newsInvitation",
      "share.petitionInvitation",
      "share.flyerHeadline",
      "share.count.goal",
      "share.count",
      "share.count.one",
      "share.remaining",
      "share.remaining.one",
      "share.flyerFree",
    ],
  },
  /** The petition page's author tools, fetched only once the author API recognised the viewer. */
  authorTools: {
    prefixes: ["authorTools.", "updates.", "error."],
    keys: ["create.goals.invalid", "auth.cancelled"],
  },
  /** What a delivery list prints besides its fields' names (`listMessages`). */
  deliveryList: {
    prefixes: ["delivery.cover.", "delivery.setAside."],
    keys: [
      "delivery.number",
      "delivery.total",
      "delivery.page",
      "delivery.footer",
      "delivery.withdrawnRow",
      "delivery.notCounted",
    ],
  },
  /** The administration section, kept out of the public account page. */
  administration: { prefixes: ["admin.", "moderation.", "history.moderation.", "report.reason.", "updates."] },
} satisfies Record<string, { prefixes?: readonly string[]; keys?: readonly string[] }>;

type MessageSet = keyof typeof MESSAGE_SETS;

/** Built once per catalog and slot length (one email-wait object each), not on every page: about 0.4 ms each. */
const builtMessages = new WeakMap<Messages, Map<string, Messages>>();

/** A script's messages (`MESSAGE_SETS`), with the email-wait strings as they read now, not the catalog's templates. */
export function clientMessages(dependencies: ServerDependencies, locale: string, set: MessageSet = "page"): Messages {
  const waits = dependencies.emailWaitMessages(locale);
  const built = builtMessages.get(waits) ?? new Map<string, Messages>();
  builtMessages.set(waits, built);
  const cacheKey = `${locale} ${set}`;
  const cached = built.get(cacheKey);
  if (cached) return cached;
  const messages = dependencies.locales[dependencies.offeredLocale(locale)] ?? {};
  const { prefixes = [], keys = [] }: { prefixes?: readonly string[]; keys?: readonly string[] } = MESSAGE_SETS[set];
  const kept = Object.fromEntries(
    Object.entries({ ...messages, ...waits }).filter(
      ([key]) => keys.includes(key) || prefixes.some((prefix) => key.startsWith(prefix)),
    ),
  );
  built.set(cacheKey, kept);
  return kept;
}

/** The administration section's messages: there "illegal" is named in full, as in the terms. */
export function adminMessages(dependencies: ServerDependencies, locale: string): Messages {
  const messages = clientMessages(dependencies, locale, "administration");
  const illegal = dependencies.translator(dependencies.offeredLocale(locale)).t("terms.hosting.short.illegal");
  return { ...messages, "moderation.category.illegal": illegal };
}

/** A delivery list's words, its fields' names too, in its petition's language (`offeredLocale` when not offered). */
export function listMessages(dependencies: ServerDependencies, document: PetitionDocument) {
  const locale = dependencies.offeredLocale(document.locale);
  const catalog = dependencies.locales[locale] ?? {};
  const names = document.signerFields.flatMap((field) => [
    field.labelKey ?? "",
    ...(field.documentTypes ?? []).flatMap((type) => [type.labelKey, type.shortLabelKey]),
  ]);
  const fieldNames = names.filter((key) => Object.hasOwn(catalog, key)).map((key) => [key, catalog[key]]);
  return {
    locale,
    messages: { ...clientMessages(dependencies, locale, "deliveryList"), ...Object.fromEntries(fieldNames) },
  };
}
