// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import {
  addDays,
  compareDays,
  daysBetween,
  fieldDefinitionSchema,
  ceilToSlot,
  expiryAfter,
  floorToSlot,
  isDay,
  parsePetitionDocument,
  storedDocument,
  parseSiteConfig,
  windowIssues,
  type FieldDefinition,
  characterUse,
  fieldKinds,
} from "../src/index.ts";

const base = {
  site: {
    name: "x",
    origin: "https://p.example",
    rpId: "p.example",
    region: "pt",
    locales: ["pt-PT"],
    defaultLocale: "pt-PT",
  },
  undertakingVersion: "pt-1",
  windows: {},
  rateLimits: {},
  retention: {},
  submission: {},
};

describe("operator configuration", () => {
  it("offers only enabled languages in the header menu", () => {
    expect(() => parseSiteConfig({ ...base, site: { ...base.site, menuLocales: ["en"] } })).toThrow(/menuLocales/);
    expect(parseSiteConfig({ ...base, site: { ...base.site, menuLocales: ["pt-PT"] } }).site.menuLocales).toEqual([
      "pt-PT",
    ]);
  });

  it("applies the window defaults and passes the window constraints", () => {
    expect(() => parseSiteConfig({ ...base, windows: { submitDelaySeconds: { min: 2, max: 1 } } })).toThrow(
      /minimum delay/,
    );
    expect(() => parseSiteConfig({ ...base, submission: { maxCiphertextBytes: 1393 } })).toThrow(
      /maxCiphertextBytes must be at least 1394, the shortest sealed record/,
    );
    expect(parseSiteConfig({ ...base, submission: { maxCiphertextBytes: 1394 } }).submission.maxCiphertextBytes).toBe(
      1394,
    );
    const config = parseSiteConfig(base);
    expect(config.windows.emailDelayMinutes).toEqual({ min: 0, max: 0 });
    expect(config.windows.ticketRedemptionGraceHours).toBe(72);
    expect(config.anonymityFloor).toBe(10);
    expect(windowIssues(config)).toEqual([]);
  });
  it("a config whose windows are inconsistent fails to boot", () => {
    expect(() => parseSiteConfig({ ...base, windows: { slotMinutes: 480 } })).toThrow(/slot length/);
    expect(() => parseSiteConfig({ ...base, windows: { slotMinutes: 7 } })).toThrow(/divide a day/);
    expect(() =>
      parseSiteConfig({
        ...base,
        windows: { emailPrivateDelayMinutes: { min: 240, max: 2000 } },
      }),
    ).toThrow(/24 h/);
    // A link works for as long as the browser keeps what it waits with, so the week's key and the group's
    // roots must be accepted that long: a key refused after 48 h would fail a link opened on day three.
    const windows = (changed: object) => ({ windows: { ...parseSiteConfig(base).windows, ...changed } }) as never;
    expect(windowIssues(windows({ ticketRedemptionGraceHours: 48 }))).toEqual([
      "windows.ticketRedemptionGraceHours must be at least windows.pendingSignatureHours",
    ]);
    expect(windowIssues(windows({ rootHistoryHours: 10 }))).toEqual([
      "windows.rootHistoryHours must be at least windows.pendingSignatureHours",
    ]);
    // The browser must still hold the signature when the latest email arrives.
    expect(() => parseSiteConfig({ ...base, windows: { pendingSignatureHours: 10 } })).toThrow(
      /pendingSignatureHours must be at least the longest email delay/,
    );
    // An email goes out at a slot boundary after its delay, and only before the last boundary of the lifetime:
    // the longest delay (24 h here) needs two slots (15 min each) after it.
    expect(windowIssues(windows({ pendingSignatureHours: 24 }))).toEqual([
      "windows.pendingSignatureHours must be at least the longest email delay " +
        "(windows.emailDelayMinutes.max, windows.emailPrivateDelayMinutes.max) plus two slots (windows.slotMinutes)",
    ]);
    expect(windowIssues(windows({ pendingSignatureHours: 25, slotMinutes: 60 }))).toHaveLength(1);
    expect(windowIssues(windows({ pendingSignatureHours: 25 }))).toEqual([]);
    expect(windowIssues(windows({ pendingSignatureHours: 26, slotMinutes: 60 }))).toEqual([]);
    // A browser waits at most 72 hours for its email, so the setting stops there.
    expect(
      windowIssues(windows({ pendingSignatureHours: 73, ticketRedemptionGraceHours: 96, rootHistoryHours: 96 })),
    ).toEqual(["windows.pendingSignatureHours must be at most 72 h: a browser waits no longer"]);
    expect(parseSiteConfig({ ...base, windows: { pendingSignatureHours: 72 } }).windows.pendingSignatureHours).toBe(72);
    // A limit set above the one it sits inside would silently mean the lower one.
    expect(() => parseSiteConfig({ ...base, rateLimits: { signingEmailsPerDay: 100 } })).toThrow(
      /rateLimits\.guestTicketsPerDay.*at most rateLimits\.signingEmailsPerDay/,
    );
    expect(() =>
      parseSiteConfig({ ...base, rateLimits: { guestTicketsPerAddressPerWeek: 5, emailsPerAddressPerWeek: 4 } }),
    ).toThrow(/rateLimits\.guestTicketsPerAddressPerWeek must be at most rateLimits\.emailsPerAddressPerWeek/);
    // The proof of work: 0 (off) to 6 bits, whole; anything else is refused with that rule, never clamped.
    expect(parseSiteConfig(base).rateLimits.proofOfWorkBits).toBe(2);
    for (const proofOfWorkBits of [0, 6])
      expect(parseSiteConfig({ ...base, rateLimits: { proofOfWorkBits } }).rateLimits.proofOfWorkBits).toBe(
        proofOfWorkBits,
      );
    for (const proofOfWorkBits of [-1, 7, 1.5])
      expect(() => parseSiteConfig({ ...base, rateLimits: { proofOfWorkBits } })).toThrow(
        /rateLimits\.proofOfWorkBits must be a whole number from 0 \(off\) to 6/,
      );
    // The downloads one shared link allows: 1 to 100, whole, refused with that rule otherwise.
    expect(parseSiteConfig(base).sharedLists.downloadsPerLink).toBe(10);
    for (const downloadsPerLink of [0, 101, 2.5])
      expect(() => parseSiteConfig({ ...base, sharedLists: { downloadsPerLink } })).toThrow(
        /sharedLists\.downloadsPerLink must be a whole number from 1 to 100/,
      );
    // The parser ignores unknown properties in `windows`.
    expect(parseSiteConfig({ ...base, windows: { emailLinkValidityHours: 48 } }).windows).not.toHaveProperty(
      "emailLinkValidityHours",
    );
    expect(() =>
      parseSiteConfig({
        ...base,
        windows: { emailDelayMinutes: { min: 50, max: 10 } },
      }),
    ).toThrow();
    expect(() => parseSiteConfig({ ...base, site: { ...base.site, defaultLocale: "en" } })).toThrow(/defaultLocale/);
    expect(() =>
      parseSiteConfig({
        ...base,
        site: { ...base.site, origin: "https://p.example/" },
      }),
    ).toThrow();
  });
});

describe("dates", () => {
  it("day arithmetic", () => {
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2026-13-45")).toBe(false);
    expect(isDay("2028-02-29")).toBe(true);
    expect(isDay(20260101)).toBe(false);
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetween("2026-10-25", "2026-11-24")).toBe(30);
    expect(compareDays("2026-01-01", "2026-01-01")).toBe(0);
    expect(compareDays("2026-01-02", "2026-01-01")).toBe(1);
    expect(floorToSlot(new Date("2026-10-25T10:37:12Z"), 15).toISOString()).toBe("2026-10-25T10:30:00.000Z");
    expect(ceilToSlot(new Date("2026-10-25T10:37:12Z"), 15).toISOString()).toBe("2026-10-25T10:45:00.000Z");
    expect(ceilToSlot(new Date("2026-10-25T10:45:00Z"), 15).toISOString()).toBe("2026-10-25T10:45:00.000Z");
    // Every row made in one slot gets the same expiry, at least the lifetime away.
    const at = (iso: string) => ({ clock: { now: () => new Date(iso) }, settings: () => ({ slotMinutes: 15 }) });
    for (const made of ["2026-10-25T10:30:00Z", "2026-10-25T10:44:59Z"]) {
      expect(expiryAfter(at(made) as never, 5).toISOString()).toBe("2026-10-25T11:00:00.000Z");
      expect(expiryAfter(at(made) as never, 12 * 60).toISOString()).toBe("2026-10-25T22:45:00.000Z");
    }
  });
});

describe("fields", () => {
  const kinds = fieldKinds();
  const fields: FieldDefinition[] = [
    {
      id: "code",
      type: "text",
      labelKey: "a",
      required: true,
      validators: [{ id: "x/digits", version: 1 }],
      reviewRole: "none",
      privacyClass: "other",
      retention: "until-purge",
    },
    {
      id: "note",
      type: "text",
      label: { "pt-PT": "Nota" },
      required: false,
      validators: [{ id: "x/digits", version: 2 }],
      reviewRole: "none",
      privacyClass: "other",
      retention: "until-purge",
    },
    {
      id: "document",
      type: "identityDocument",
      labelKey: "b",
      required: true,
      validators: [],
      normalizer: { id: "x/upper", version: 1 },
      reviewRole: "document",
      privacyClass: "identity",
      retention: "until-purge",
      documentTypes: [
        {
          id: "cc",
          labelKey: "cc",
          shortLabelKey: "cc",
          validators: [{ id: "x/digits", version: 1 }],
        },
      ],
    },
    {
      id: "agree",
      type: "declaration",
      labelKey: "c",
      required: true,
      validators: [],
      reviewRole: "none",
      privacyClass: "other",
      retention: "until-purge",
    },
  ];

  it("keeps each value within its type's character limit, and a document number to its characters", () => {
    expect(kinds.personName.shape("x".repeat(100), fields[0]!)).toBe("ok");
    expect(kinds.personName.shape("x".repeat(101), fields[0]!)).toBe("too-large");
    expect(kinds.identityDocument.shape({ type: "cc", number: "12345678 9 ZZ1" }, fields[2]!)).toBe("ok");
    expect(kinds.identityDocument.shape({ type: "cc", number: "AB-12.345/6789 WWWWW" }, fields[2]!)).toBe("ok");
    expect(kinds.identityDocument.shape({ type: "cc", number: "1".repeat(21) }, fields[2]!)).toBe("too-large");
    expect(kinds.identityDocument.shape({ type: "cc", number: "12_34" }, fields[2]!)).toBe("malformed");
    expect(kinds.identityDocument.shape({ type: "other", number: "1", typeName: "x".repeat(61) }, fields[2]!)).toBe(
      "too-large",
    );
  });

  it("says how much of its limit a value uses, and which rule it breaks", () => {
    expect(characterUse("personName", "x".repeat(80))).toEqual({ count: 80, max: 100 });
    expect(characterUse("personName", "x".repeat(101))).toEqual({ count: 101, max: 100, errorKey: "fields.tooLong" });
    expect(characterUse("identityDocument", { type: "cc", number: "x".repeat(18) })).toEqual({ count: 18, max: 20 });
    expect(characterUse("identityDocument", { type: "cc", number: "12_34" })).toMatchObject({
      errorKey: "fields.documentCharacters",
    });
    expect(characterUse("declaration", true)).toBeUndefined();
  });

  it("rejects malformed field definitions and empty petition documents", () => {
    expect(fieldDefinitionSchema.safeParse({ ...fields[0], labelKey: undefined }).success).toBe(false);
    expect(parsePetitionDocument({})).toBeUndefined();
  });
  it("reads a stored text the site erased (a removed petition) as no text, never as a failure", () => {
    expect(storedDocument({ document: null })).toBeUndefined();
    expect(storedDocument(undefined)).toBeUndefined();
  });
  it("keeps the ids and types starting with _ for the app's own fields, each with a kind that takes only its values", async () => {
    const { appField, appFieldKinds } = await import("../src/field-model.ts");
    for (const id of ["_signer", "_guestWithdrawalTag"] as const) {
      expect(fieldDefinitionSchema.safeParse({ ...fields[0], id }).success).toBe(false);
      expect(fieldDefinitionSchema.safeParse({ ...fields[0], type: id }).success).toBe(false);
      expect(appFieldKinds[id].isEmpty("")).toBe(true);
    }
    expect(fieldDefinitionSchema.safeParse({ ...fields[0], id: "guestWithdrawalTag" }).success).toBe(true);
    const tag = appField("_guestWithdrawalTag");
    expect(appFieldKinds._guestWithdrawalTag.shape("ab".repeat(32), tag)).toBe("ok");
    for (const value of ["AB".repeat(32), "ab".repeat(33), "not a tag", 7, undefined])
      expect(appFieldKinds._guestWithdrawalTag.shape(value, tag)).toBe("malformed");
    for (const value of ["member", "guest", "author"]) expect(appFieldKinds._signer.shape(value, tag)).toBe("ok");
    for (const value of ["admin", "constructor", "", 1])
      expect(appFieldKinds._signer.shape(value, tag)).toBe("malformed");
  });
});

describe("i18n", async () => {
  const { createTranslator, negotiateLocale, languageName } = await import("../src/index.ts");
  it("formats days as in the design and fills placeholders", () => {
    const pt = createTranslator("pt-PT", { hello: "Olá {name}, {count} assinaturas" });
    expect(pt.day("2026-10-25")).toBe("25 out 2026");
    expect(createTranslator("en", {}).day("2026-10-25")).toBe("25 Oct 2026");
    expect(pt.t("hello", { name: "Ana", count: 1284 })).toBe(
      "Olá Ana, 1284 assinaturas".replace("1284", pt.number(1284)),
    );
    expect(pt.t("missing")).toBe("missing");
    for (const key of ["constructor", "toString", "__proto__"]) expect(pt.t(key)).toBe(key);
    expect(pt.t("hello")).toBe("Olá {name}, {count} assinaturas");
  });
  it("negotiates locales", () => {
    expect(negotiateLocale("en-GB,en;q=0.9,pt;q=0.8", ["pt-PT", "en"], "pt-PT")).toBe("en");
    expect(negotiateLocale("pt-BR", ["pt-PT", "en"], "en")).toBe("pt-PT");
    expect(negotiateLocale("de", ["pt-PT", "en"], "pt-PT")).toBe("pt-PT");
    expect(negotiateLocale(undefined, ["pt-PT"], "pt-PT")).toBe("pt-PT");
    expect(negotiateLocale("en;q=0.5,pt-PT", ["pt-PT", "en"], "en")).toBe("pt-PT");
    expect(negotiateLocale("mwl-PT,mwl;q=0.9", ["pt-PT", "mwl", "en"], "pt-PT")).toBe("mwl");
  });
  it("formats Mirandese without falling back to the host's English ICU data", () => {
    const mwl = createTranslator("mwl", { signatures: "{count} assinaturas" });
    expect(mwl.number(12345.6)).toBe(createTranslator("pt-PT", {}).number(12345.6));
    expect(mwl.t("signatures", { count: 12345 })).toBe(`${mwl.number(12345)} assinaturas`);
    expect(mwl.day("2026-02-01")).toBe("1 feb 2026");
    expect(mwl.day("2026-11-06")).toBe("6 nob 2026");
    expect(languageName("mwl", "mwl")).toBe("Mirandés");
    expect(languageName("mwl", "en")).toBe("Mirandés");
  });
});
