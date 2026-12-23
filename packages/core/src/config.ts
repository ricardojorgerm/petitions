// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Operator configuration, validated with zod at boot and frozen. A configuration whose windows
 * are inconsistent fails to boot. The limits' bounds, labels and the rules between settings are written here
 * once for this check, the administrator's change check (limit-changes.ts) and the administrator's page.
 */
import { z } from "zod";
import { sealedRecordLength } from "@petitions/crypto";
import { MAX_WORK_BITS } from "@petitions/crypto/work";
import { MAX_LOG_PAGE_SIZE, MAX_PENDING_HOURS, REGION_ID, SMALLEST_ANONYMITY_FLOOR } from "./constants.ts";
import { DEFAULT_SLOT_MINUTES, MAX_SLOT_MINUTES, MINUTES_PER_DAY, slotDividesDay } from "./dates.ts";
import type { LimitValues, ProtocolParameters } from "./rows.ts";

/** What an account's ticket allowance may be set to, in the config file and by the administrator alike. */
const TICKET_SLOTS = { min: 1, max: 10 } as const;
const TICKETS_PER_DEVICE = { min: 1, max: 20 } as const;
const DOWNLOADS_RULE =
  "sharedLists.downloadsPerLink must be a whole number from 1 to 100: the downloads one link allows";
const WORK_BITS_RULE = `rateLimits.proofOfWorkBits must be a whole number from 0 (off) to ${MAX_WORK_BITS}: each bit doubles a visitor's wait, and ${MAX_WORK_BITS} is several seconds on a phone`;
const hexColour = z.string().regex(/^#[0-9a-fA-F]{6}$/);
/** A colour as #rrggbb, or the name of one in `site.palette`. */
const colour = z.string().regex(/^(#[0-9a-fA-F]{6}|[a-z0-9-]+)$/);
const cardTone = z.object({ background: colour.optional(), text: colour.optional(), highlight: colour.optional() });
const toneName = z.string().regex(/^[a-z0-9-]+$/);
/** A number from `min` to `max`; outside them the setting is refused by `rule`. */
const within = (min: number, max: number, rule: string) => z.number({ error: rule }).min(min, rule).max(max, rule);
const minutes = z.number().int().positive();
const hours = z.number().int().positive();
const days = z.number().int().positive();
const range = z.object({ min: minutes, max: minutes }).refine((value) => value.min <= value.max, "min must be ≤ max");
/** A range that may start at 0: no extra wait beyond the next sending moment. */
const delayRange = z
  .object({ min: z.number().int().min(0), max: z.number().int().min(0) })
  .refine((value) => value.min <= value.max, "min must be ≤ max");

export const siteConfigSchema = z
  .object({
    site: z.object({
      name: z.string().min(1).max(80),
      origin: z.url().refine((value) => !value.endsWith("/"), "origin must not end with /"),
      rpId: z.string().min(1),
      region: z.string().regex(REGION_ID),
      locales: z.array(z.string()).min(1),
      /**
       * The languages offered in the header's short switch (PT · EN …). Every language in `locales` is
       * always listed in the footer, so the others stay one click away. Defaults to all of `locales`.
       */
      menuLocales: z.array(z.string()).min(1).optional(),
      defaultLocale: z.string(),
      /**
       * The site's colours, as #rrggbb: buttons, links and bars; the page and fields; header, footer, boxes and borders.
       * The rest of both themes derives from them; unset, the stylesheet's own (apps/server/src/brand-colours.ts).
       */
      accentColor: colour.optional(),
      pageColor: colour.optional(),
      panelColor: colour.optional(),
      /** The light theme's text; its muted text follows it. Unset, the stylesheet's, turned with the panel colour. */
      textColor: colour.optional(),
      /** The footer's ground in both themes; its text is white or the text colour, whichever reads better. */
      footerColor: colour.optional(),
      /** A band across the page behind the home page's headline and search, in the light theme. */
      bandColor: colour.optional(),
      /** Colours by name (lowercase letters, digits and hyphens): a colour setting may give a name in place of #rrggbb. */
      palette: z.record(z.string().regex(/^[a-z0-9-]+$/), hexColour).optional(),
      /** The operator's SVG logo, a path from config/: it takes the place of the built-in mark everywhere. */
      logo: z.string().min(1).optional(),
      /** The logo for the dark theme and dark surfaces. */
      logoDark: z.string().min(1).optional(),
      /** A TrueType font file, a path from config/, for the site's name only (in place of Libre Caslon Text Bold). */
      nameFont: z.string().min(1).optional(),
      /** Two TrueType files of one family, weights 400 and 700, for all text (in place of Public Sans). */
      textFont: z
        .object({
          regular: z.string().min(1),
          bold: z.string().min(1),
          /** The weight and letter spacing (in em) of headings and of card and flyer titles. */
          headingWeight: within(400, 800, "site.textFont.headingWeight must be a weight from 400 to 800").optional(),
          headingTracking: within(-0.05, 0, "site.textFont.headingTracking must be from -0.05 to 0 (em)").optional(),
        })
        .optional(),
      /** The corners of buttons, fields, panels, cards and notices, in pixels; square where unset. */
      cornerRadius: within(0, 16, "site.cornerRadius must be from 0 to 16 (pixels)").optional(),
      /** The logo's height beside the name, as a multiple of the name's; the same height where unset. */
      logoScale: within(
        0.5,
        3,
        "site.logoScale must be from 0.5 to 3 (the logo's height for a name height of 1)",
      ).optional(),
      /** A flow's steps as a list of all of them, or as one line naming the current step. */
      stepStyle: z.enum(["list", "compact"], { error: 'site.stepStyle must be "list" or "compact"' }).default("list"),
      /** The header's button for a new petition: outlined, so the page's own action leads, or filled like it. */
      createButton: z
        .enum(["outlined", "solid"], { error: 'site.createButton must be "outlined" or "solid"' })
        .default("outlined"),
      /** The petitions on the home page: one under the other, or the leading one beside the next three, then compact rows. */
      exploreLayout: z
        .enum(["list", "featured"], { error: 'site.exploreLayout must be "list" or "featured"' })
        .default("list"),
      /** Groups on a page: in boxes of the panel colour, or open on the page, side columns set apart by a line. */
      panels: z.enum(["filled", "open"], { error: 'site.panels must be "filled" or "open"' }).default("filled"),
      /** The top of an email: a band of the accent colour, or the name on the email's own ground, in the site's colours. */
      emailHeader: z.enum(["band", "plain"], { error: 'site.emailHeader must be "band" or "plain"' }).optional(),
      /** An SVG of the site's name, shown in place of the typed name; `nameImageDark` is the dark theme's. */
      nameImage: z.string().min(1).optional(),
      nameImageDark: z.string().min(1).optional(),
      /** A decorative SVG shown once a signature is received; each `…Dark` is the one for the dark theme and dark surfaces. */
      receivedImage: z.string().min(1).optional(),
      receivedImageDark: z.string().min(1).optional(),
      /** A decorative SVG strip, as wide as the page: above the footer, and along the foot of the wide card and the flyer. */
      footerImage: z.string().min(1).optional(),
      footerImageDark: z.string().min(1).optional(),
      /** A decorative SVG shown beside the editor's first writing tip. */
      tipImage: z.string().min(1).optional(),
      tipImageDark: z.string().min(1).optional(),
      /** A small decorative SVG in the background of pages: beside the home page's search, and above the footer. */
      skyImage: z.string().min(1).optional(),
      skyImageDark: z.string().min(1).optional(),
      /** The wide card (an SVG, 1200 by 630) of links to pages that are not a petition's. */
      siteCard: z.string().min(1).optional(),
      /** An SVG mark simple enough for small sizes: the tab's icon and the icons up to 64 pixels come from it. */
      icon: z.string().min(1).optional(),
      /** The icon's SVG for the dark theme, where one of the site's own texts shows it. */
      iconDark: z.string().min(1).optional(),
      /** The site's own texts: a Markdown file for a language, a path from config/ (see config/site.example.ts). */
      text: z.record(z.string(), z.string().min(1)).optional(),
      /**
       * The tones share cards and the flyer are drawn in, by name: each a background, the text's colour and the call
       * to action's. `dark` and `light` are built in, on the accent and on the page colour; the text is white or the
       * theme's text colour (whichever reads better), and the call to action is in the text's colour.
       */
      cardTones: z.record(toneName, cardTone).optional(),
      /** The tone of the wide card and the square card, each dark where unset, and of the flyer's whole page. */
      cardTone: z
        .object({ wide: toneName.optional(), square: toneName.optional(), flyer: toneName.optional() })
        .optional(),
      /** An SVG illustration for the wide card and for the square one (unset, the wide card's). */
      cardImage: z.string().min(1).optional(),
      squareCardImage: z.string().min(1).optional(),
      /** What cards and the flyer leave out where false: the count and its bar, the closing date, the author. */
      cardShows: z
        .object({
          count: z.boolean().default(true),
          deadline: z.boolean().default(true),
          author: z.boolean().default(true),
        })
        .optional(),
      contactRelay: z.string().optional(),
      /** The text of /robots.txt, which says what crawlers may read; without it the site has none. */
      robots: z.string().min(1).optional(),
      /** Whether /sitemap.xml lists the home page and the public petitions, for search engines. */
      sitemap: z.boolean().default(false),
      /** A local or test deployment: the header shows a small "Demo" badge beside the name. */
      demo: z.boolean().optional(),
      /**
       * Whether a first visit follows the browser's language (the default). A site whose content is all in
       * one language can set false to open in `defaultLocale`; visitors can still switch.
       */
      followBrowserLanguage: z.boolean().optional(),
      sourceUrl: z.url().startsWith("https://").optional(),
      /** Who runs this deployment, shown on the terms page. Set it for any public deployment. */
      operator: z
        .object({
          name: z.string().min(1).max(200),
          /** An email address or an https:// page, for requests that cannot go through an account. */
          contact: z.string().min(3).max(200),
        })
        .optional(),
    }),
    fields: z
      .object({
        allowCustom: z.boolean().default(true),
        catalog: z.array(z.string()).optional(),
      })
      .default({ allowCustom: true }),
    undertakingVersion: z.string(),
    windows: z.object({
      ticketEpochIssuanceDays: days.default(7),
      ticketRedemptionGraceHours: hours.default(72),
      /**
       * The public clock: public state, the logs and the email queue advance one slot at a time,
       * and every stored expiry is rounded up to a slot boundary.
       */
      slotMinutes: minutes.default(DEFAULT_SLOT_MINUTES),
      /**
       * The normal email route: the mail waits for the next sending moment (a slot boundary), sent together
       * with every other mail queued in that slot. A range above 0 adds a random wait before that moment.
       */
      emailDelayMinutes: delayRange.default({ min: 0, max: 0 }),
      /** The "more time" option the signer can choose: a longer random wait, then the next sending moment. */
      emailPrivateDelayMinutes: range.default({ min: 240, max: MINUTES_PER_DAY }),
      rootHistoryHours: hours.default(72),
      pendingSignatureHours: hours.default(72),
      challengeMinutes: minutes.default(5),
      resumeTokenMinutes: minutes.default(10),
      issuanceCacheMinutes: minutes.default(10),
      freshSessionMinutes: minutes.default(5),
      sessionHours: hours.default(12),
      /**
       * After an account-identified request, a device's next signature uses the email route for this long, and its
       * background identified requests wait this long after a signature. 0 (the default) turns it off: it helps only
       * against a site that does not see addresses.
       */
      identifiedWindowHours: z.number().int().min(0).max(72).default(0),
      /** Email route: random wait in the browser between opening the link and submitting. Off by default. */
      submitDelaySeconds: z
        .object({ min: z.number().int().min(0), max: z.number().int().min(0) })
        .default({ min: 0, max: 0 }),
    }),
    anonymityFloor: z.number().int().min(SMALLEST_ANONYMITY_FLOOR).default(10),

    /** Group capacity is 2^treeDepth members; entries stay until a renewal replaces the group. */
    treeDepth: z.number().int().min(16).max(32).default(24),
    rateLimits: z.object({
      emailsPerAddressPerWeek: z.number().int().positive().default(10),
      /**
       * Signing emails per day, site-wide, members' and guests' together: beyond it the email routes answer
       * "busy" for every mailbox. A ceiling on what the site hands its mail relay, above any ordinary day.
       */
      signingEmailsPerDay: z.number().int().positive().default(50_000),
      /** Withdrawal emails per day, site-wide: a budget of their own, which no amount of signing uses up. */
      withdrawalEmailsPerDay: z.number().int().positive().default(50_000),
      /** Whether guest signing emails are issued (signing by email, without an account). */
      guestSignatures: z.boolean().default(true),
      /** Guest signing emails per day, site-wide, at most `signingEmailsPerDay`; default `admissionsPerDay`. */
      guestTicketsPerDay: z.number().int().positive().optional(),
      /** Guest signing emails per mailbox per week, at most `emailsPerAddressPerWeek`, which is its default. */
      guestTicketsPerAddressPerWeek: z.number().int().positive().optional(),
      requestsPerIpPerMinute: z.number().int().positive().default(30),
      /** Unexpired single-use challenges allowed at once, per purpose; beyond it new ones are refused ("try later"). */
      maxOutstandingChallenges: z.number().int().positive().default(100_000),
      /**
       * Group places per day, site-wide, reserved when an admission is signed at the email step. When the day's places are taken, the email step answers "busy".
       */
      admissionsPerDay: z.number().int().positive().default(5_000),
      /** Device slots per account for the weekly allowance; a device without one uses email. */
      ticketSlotsPerAccount: z.number().int().min(TICKET_SLOTS.min).max(TICKET_SLOTS.max).default(3),
      /** Tickets each slot collects per epoch, in one fixed-size request. */
      ticketsPerDevicePerWeek: z.number().int().min(TICKETS_PER_DEVICE.min).max(TICKETS_PER_DEVICE.max).default(5),
      /** Reports an account may file per day, each with an anonymous membership proof for one of its report slots. */
      reportsPerAccountPerDay: z.number().int().min(1).max(20).default(3),
      /** Admission-carrying email requests per mailbox per week; beyond it the answer is the same and no email goes. */
      emailAdmissionsPerAddressPerWeek: z.number().int().positive().default(2),
      /**
       * Each email domain's daily share of admission places and of signing-ticket emails; default 1 % of
       * `admissionsPerDay`.
       */
      admissionsPerDomainPerDay: z.number().int().positive().optional(),
      /**
       * The proof of work's leading zero bits (@petitions/crypto/work), asked of the contact forms, the anonymous
       * writes and publishing: each bit doubles a visitor's wait (2: about 0.3 s on a phone); 0 turns it off.
       */
      proofOfWorkBits: z
        .number(WORK_BITS_RULE)
        .int(WORK_BITS_RULE)
        .min(0, WORK_BITS_RULE)
        .max(MAX_WORK_BITS, WORK_BITS_RULE)
        .default(2),
      /** Providers limited per mailbox only; default the region pack's list. */
      exemptDomains: z.array(z.string()).optional(),
    }),
    retention: z.object({
      autoArchiveAfterCloseDays: days.default(90),
      purgeAfterArchiveDays: days.default(180),
      emailRateTtlDays: z.literal(7).default(7),
      /** Days a closed report is kept before it is deleted. */
      reportDaysAfterClose: days.default(180),
    }),
    moderation: z
      .object({
        /** Petitions automated checks may hide for review per day, site-wide; a person reviews each one. */
        automatedHidesPerDay: z.number().int().min(0).max(1_000).default(10),
      })
      .default({ automatedHidesPerDay: 10 }),
    sharedLists: z
      .object({
        downloadsPerLink: z
          .number(DOWNLOADS_RULE)
          .int(DOWNLOADS_RULE)
          .min(1, DOWNLOADS_RULE)
          .max(100, DOWNLOADS_RULE)
          .default(10),
      })
      .default({ downloadsPerLink: 10 }),
    maxOpenDays: days.default(365),
    maxExtensionDays: days.default(90),
    intake: z.object({ maxDeferredSlots: z.number().int().min(0).max(2).default(0) }).default({ maxDeferredSlots: 0 }),
    submission: z.object({
      maxCiphertextBytes: z.number().int().positive().default(16_384),
      responseFloorMilliseconds: z.number().int().min(0).default(1_500),
      /**
       * Entries per page of a public log; readers follow `next` until it is null. Set once: a browser that has
       * read the transparency log refuses it at another page size.
       */
      logPageSize: z.number().int().positive().max(MAX_LOG_PAGE_SIZE).default(5_000),
    }),
  })
  .superRefine((config, context) => {
    if (config.windows.submitDelaySeconds.min > config.windows.submitDelaySeconds.max)
      context.addIssue({
        code: "custom",
        message: "minimum delay must not exceed maximum delay",
        path: ["windows", "submitDelaySeconds", "max"],
      });
    const shortest = sealedRecordLength(0);
    if (config.submission.maxCiphertextBytes < shortest)
      context.addIssue({
        code: "custom",
        message: `submission.maxCiphertextBytes must be at least ${shortest}, the shortest sealed record a new petition's key makes`,
        path: ["submission", "maxCiphertextBytes"],
      });
    for (const issue of windowIssues(config)) context.addIssue({ code: "custom", message: issue, path: ["windows"] });
    const limits = { ...config.rateLimits, ...guestTicketLimits(config.rateLimits) };
    for (const { limit, ceiling } of ceilingsBroken(limits))
      context.addIssue({
        code: "custom",
        message: `rateLimits.${limit} must be at most rateLimits.${ceiling}`,
        path: ["rateLimits", limit],
      });
    for (const locale of config.site.menuLocales ?? [])
      if (!config.site.locales.includes(locale))
        context.addIssue({
          code: "custom",
          message: `menuLocales: ${locale} must be one of locales`,
          path: ["site", "menuLocales"],
        });
    if (!config.site.locales.includes(config.site.defaultLocale)) {
      context.addIssue({
        code: "custom",
        message: "defaultLocale must be one of locales",
        path: ["site"],
      });
    }
  });

/** A value and everything it holds, read-only. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

/**
 * The configuration the server booted with, frozen. The values that change while it runs (the epoch's protocol
 * parameters, the time zone, the administrator's request rate) are read from `context.settings()`.
 */
export type SiteConfig = DeepReadonly<z.infer<typeof siteConfigSchema>>;
export type SiteConfigInput = z.input<typeof siteConfigSchema>;

export type NumericLimit = Exclude<
  keyof LimitValues,
  "exemptDomains" | "nextProtocol" | "guestSignatures" | "timeZone"
>;

/** A setting's hard bounds and its label on the administrator's page; a `nullable` one may be left empty (off). */
export type LimitField = { min: number; max: number; nullable?: boolean; label: string };

/** The limits, in the order the administrator's page lists them. */
export const LIMIT_BOUNDS: Readonly<Record<NumericLimit, LimitField>> = {
  accountsPerDay: { min: 1, max: 10_000_000, nullable: true, label: "admin.limits.accounts" },
  publicationsPerDay: { min: 1, max: 10_000_000, nullable: true, label: "admin.limits.publications" },
  admissionsPerDay: { min: 1, max: 1_000_000, label: "admin.limits.admissions" },
  admissionsPerDomainPerDay: { min: 1, max: 1_000_000, label: "admin.limits.perDomain" },
  emailAdmissionsPerAddressPerWeek: { min: 1, max: 100, label: "admin.limits.admissionsPerAddress" },
  emailsPerAddressPerWeek: { min: 1, max: 1_000, label: "admin.limits.emailsPerAddress" },
  guestTicketsPerDay: { min: 1, max: 1_000_000, label: "admin.limits.guestPerDay" },
  guestTicketsPerAddressPerWeek: { min: 1, max: 1_000, label: "admin.limits.guestPerAddress" },
  requestsPerIpPerMinute: { min: 5, max: 100_000, label: "admin.limits.requestsPerIp" },
  maxOutstandingChallenges: { min: 100, max: 10_000_000, label: "admin.limits.challenges" },
};

/**
 * The protocol parameters' bounds on this site: a slot is at most an hour and no longer than the shortest
 * delay of the "more time" email.
 */
export const protocolBounds = (
  config: Pick<SiteConfig, "windows">,
): Readonly<Record<keyof ProtocolParameters, LimitField>> => ({
  anonymityFloor: { min: SMALLEST_ANONYMITY_FLOOR, max: 100_000, label: "admin.protocol.floor" },
  slotMinutes: {
    min: 1,
    max: Math.min(MAX_SLOT_MINUTES, config.windows.emailPrivateDelayMinutes.min),
    label: "admin.protocol.slot",
  },
  ticketsPerDevicePerWeek: { ...TICKETS_PER_DEVICE, label: "admin.protocol.tickets" },
  ticketSlotsPerAccount: { ...TICKET_SLOTS, label: "admin.protocol.slots" },
});

/**
 * The longest slot, in minutes, that leaves every email a moment to be sent. An email goes out at the first
 * slot boundary at or after the end of its delay, and only before the last boundary within the pending
 * lifetime (`queuedEmail`): two whole slots after the longest delay always hold a boundary before that last one.
 */
export const emailSlotRoom = (windows: SiteConfig["windows"]): number =>
  (windows.pendingSignatureHours * 60 - Math.max(windows.emailDelayMinutes.max, windows.emailPrivateDelayMinutes.max)) /
  2;

/** The guest limits the config file starts with: where it sets none, everyone's. */
export const guestTicketLimits = (limits: SiteConfig["rateLimits"]) => ({
  guestTicketsPerDay: limits.guestTicketsPerDay ?? limits.admissionsPerDay,
  guestTicketsPerAddressPerWeek: limits.guestTicketsPerAddressPerWeek ?? limits.emailsPerAddressPerWeek,
});

/** Each limit that sits inside another, by the outer one: above it, the outer one would be the real limit. */
const CEILINGS = [
  ["guestTicketsPerDay", "signingEmailsPerDay"],
  ["guestTicketsPerAddressPerWeek", "emailsPerAddressPerWeek"],
] as const;

type CeilingSetting = (typeof CEILINGS)[number][number];

/** Which of `limits`, as they would be in force, are set above the one they sit inside. */
export const ceilingsBroken = (limits: Readonly<Record<CeilingSetting, number>>) =>
  CEILINGS.map(([limit, ceiling]) => ({ limit, ceiling, max: limits[ceiling] })).filter(
    ({ limit, max }) => limits[limit] > max,
  );

/** The constraints between the windows, as human-readable failures. */
export function windowIssues(config: Pick<SiteConfig, "windows">): string[] {
  const windows = config.windows;
  const issues: string[] = [];
  const maxDelayMinutes = Math.max(windows.emailDelayMinutes.max, windows.emailPrivateDelayMinutes.max);
  // The normal route may send at the next sending moment; the "more time" option must wait at least one slot.
  const minDelayMinutes = windows.emailPrivateDelayMinutes.min;
  const pendingHours = windows.pendingSignatureHours;
  if (maxDelayMinutes > MINUTES_PER_DAY) issues.push("email delay must be at most 24 h");
  if (windows.slotMinutes > minDelayMinutes)
    issues.push("slot length must be at most the minimum delay of the more-time email option");
  if (!slotDividesDay(windows.slotMinutes)) issues.push("slot length must divide a day");
  // An email's link works for as long as the browser keeps what it waits with (the pending lifetime): the
  // email must go out within it, and the week's key and the group's roots must be accepted for all of it.
  if (windows.slotMinutes > emailSlotRoom(windows))
    issues.push(
      "windows.pendingSignatureHours must be at least the longest email delay " +
        "(windows.emailDelayMinutes.max, windows.emailPrivateDelayMinutes.max) plus two slots (windows.slotMinutes)",
    );
  if (pendingHours > MAX_PENDING_HOURS)
    issues.push(`windows.pendingSignatureHours must be at most ${MAX_PENDING_HOURS} h: a browser waits no longer`);
  for (const outlasting of ["ticketRedemptionGraceHours", "rootHistoryHours"] as const)
    if (windows[outlasting] < pendingHours)
      issues.push(`windows.${outlasting} must be at least windows.pendingSignatureHours`);
  return issues;
}

export function parseSiteConfig(input: unknown): SiteConfig {
  return deepFreeze(siteConfigSchema.parse(input));
}

function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}
