// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The write schemas conform to the archive: whatever a field of `written` accepts, PostgreSQL holds as sent and the
 * archive's encoder and decoder return unchanged. Variants of the boundary values (a control character, half a
 * surrogate pair, one entry more) may be refused, but one that is accepted must conform too.
 */
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { LAYERED_KEY_LIMITS, toBase64Url } from "@petitions/crypto";
import { decodeRecord, encodeRecord } from "../src/archive.ts";
import { PETITION_DOCUMENT_SCHEMA, parsePetitionDocument } from "../src/petition-document.ts";
import { MAX_BLOB_BYTES, MAX_CREDENTIALS_PER_ACCOUNT, written } from "../src/schemas.ts";

type Kind = keyof typeof written;
const schema = (kind: Kind, field: string) => (written[kind] as Record<string, z.ZodType>)[field]!;
const day = "2026-11-01";
/** A sound record of each kind with written fields, in the archive's JSON. */
const records: Record<Kind, Record<string, unknown>> = {
  keyring: {
    accountId: "a1",
    encryptedKeyring: "",
    passkeyWraps: {},
    recovery: { wrap: "", publicKey: "" },
    writePublicKey: "",
    updatedDay: day,
    revision: 1,
  },
  profile: {
    accountId: "a1",
    handle: "abc",
    displayName: "A",
    bio: "",
    website: "",
    contactRelay: false,
    memberSince: day,
  },
  blob: { accountId: "a1", kind: "vault", blobId: "b1", data: "", revision: 1, updatedDay: day },
  petition: {
    id: "p1",
    slug: "petition",
    state: "open",
    publishedOn: day,
    closesOn: day,
    extended: false,
    closedOn: null,
    deliveredOn: null,
    admittedOn: null,
    adhesionEndsOn: null,
    archivedOn: null,
    purgedOn: null,
    removedOn: null,
    goals: { milestones: [] },
    privateKeyWraps: [],
    reviewedCount: { count: 0, day },
    version: { document: "{}", publishEvidence: "{}", day },
  },
  report: {
    id: "r1",
    petitionId: null,
    reason: "other",
    details: "",
    day,
    fromAuthor: false,
    status: "open",
    closedOn: null,
    actionId: null,
  },
  moderationAction: {
    id: "m1",
    petitionId: "p1",
    action: "unpublish",
    category: null,
    policyVersion: "1",
    note: "",
    actor: "person",
    credentialId: "c1",
    evidence: "{}",
    revision: 1,
    day,
    nonceHash: null,
    requestHash: null,
  },
};

const base64 = (length: number) => toBase64Url(new Uint8Array(length).fill(255));
/** `length` UTF-16 units: a combining mark, a direction override, and text outside the basic plane. */
const text = (length: number) => "e\u0301\u202e" + "é".repeat((length - 3) % 2) + "😀".repeat((length - 3) >> 1);
const boundaries: { [K in Kind]: Record<keyof (typeof written)[K], unknown[]> } = {
  keyring: {
    encryptedKeyring: [base64(150_000), base64(149_999), ""],
    passkeyWraps: [{ [text(1400)]: base64(300), other: base64(1) }, {}],
    recovery: [
      { wrap: base64(300), publicKey: base64(LAYERED_KEY_LIMITS.publicKeyBytes) },
      { wrap: base64(298), publicKey: base64(32) },
    ],
    writePublicKey: [base64(LAYERED_KEY_LIMITS.publicKeyBytes), base64(32)],
  },
  profile: {
    contact: [`https://${text(192)}`, "a@b.pt"],
    handle: ["a".repeat(40)],
    displayName: [text(80)],
    bio: [`${text(998)}\n\t`, ""],
    website: [`https://${text(192)}`, ""],
    contactRelay: [true],
  },
  blob: { data: [base64(MAX_BLOB_BYTES), base64(1), ""] },
  petition: {
    goals: [{ milestones: Array<number>(10).fill(10_000_000) }, { milestones: [] }],
    privateKeyWraps: [Array<object>(10).fill({ wrapId: text(40), wrapped: text(400) }), []],
    reviewedCount: [{ count: Number.MAX_SAFE_INTEGER }, { count: 0 }],
  },
  report: { details: [`${text(1998)}\r\n`, ""] },
  moderationAction: { note: [`${text(1999)}\n`, ""] },
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const ENDS = ["\u0000", "\ud83d", "\ude00", "\u0001", "\u2028", "B", "/", "="];
/** `value` changed in one place: a string's end, a number, an array's length, or one member or key of either. */
function* variants(value: unknown): Generator<unknown> {
  if (typeof value === "string") {
    const shorter = [...value].slice(0, -1).join("");
    for (const end of ENDS) yield* [shorter + end, value + end];
  } else if (typeof value === "number") yield* [value + 1, -1, 0.5];
  else if (Array.isArray(value)) {
    if (value.length) yield [...value, value[0]];
    for (const member of variants(value[0])) yield [member, ...value.slice(1)];
  } else if (isObject(value))
    for (const [key, member] of Object.entries(value)) {
      const { [key]: _member, ...rest } = value;
      for (const changed of variants(member)) yield { ...value, [key]: changed };
      for (const changed of variants(key)) yield { ...rest, [changed as string]: member };
    }
}

/** What PostgreSQL does not hold as sent: U+0000 in no text, and half a surrogate pair only as U+FFFD. */
function unheld(value: unknown): boolean {
  if (typeof value === "string") return /[\0\p{Cs}]/u.test(value);
  if (Array.isArray(value)) return value.some(unheld);
  return isObject(value) && Object.entries(value).flat().some(unheld);
}

/** Why `input` does not conform as `kind.field`; undefined when it does, or when the field refuses it. */
function gap(kind: Kind, field: string, input: unknown): string | undefined {
  const parsed = schema(kind, field).safeParse(input);
  if (!parsed.success) return undefined;
  const sent = encodeRecord(parsed.data);
  if (unheld(sent)) return "PostgreSQL does not hold it as sent";
  const before = records[kind][field];
  const record = { ...records[kind], [field]: isObject(before) && isObject(sent) ? { ...before, ...sent } : sent };
  try {
    const decoded = encodeRecord(decodeRecord(kind, JSON.parse(JSON.stringify(record))));
    return isDeepStrictEqual(decoded, record) ? undefined : "the archive decodes it changed";
  } catch {
    return "the archive does not decode it";
  }
}

describe("write schemas conform to the archive", () => {
  const kinds = Object.keys(written) as Kind[];

  it.each(kinds.flatMap((kind) => Object.keys(written[kind]).map((field) => [kind, field] as const)))(
    "%s.%s accepts its boundary values, and nothing the archive would not return",
    (kind, field) => {
      // Each field in `written` has boundary values here and must also appear in its archive record.
      const values = (boundaries[kind] as Record<string, unknown[]>)[field]!;
      const gaps: string[] = [];
      for (const value of values) {
        expect(schema(kind, field).safeParse(value).success).toBe(true);
        expect(gap(kind, field, value)).toBeUndefined();
        for (const input of variants(value)) {
          const reason = gap(kind, field, input);
          if (reason) gaps.push(`${reason}: ${[...JSON.stringify(input)].slice(-24).join("")}`);
        }
      }
      expect(gaps).toEqual([]);
    },
  );
});

const key = toBase64Url(new Uint8Array(32));
/** A sound petition document with every optional text it can hold. */
const petitionDocument = {
  schema: PETITION_DOCUMENT_SCHEMA,
  reopenAllowed: false,
  petitionId: "00000000-0000-4000-8000-000000000000",
  locale: "pt-PT",
  thankYou: "Obrigado.",
  title: "Um título",
  summary: "Resumo.",
  sections: [{ id: "pedido", title: "O pedido", body: "Texto." }],
  translations: {
    en: { title: "A title", summary: "Summary.", sections: [{ id: "pedido", title: "The ask", body: "Text." }] },
  },
  recipient: { name: "Assembleia", suggestionId: "am-lisboa" },
  eligibleGroup: "members",
  signerFields: [
    {
      id: "fullName",
      type: "text",
      labelKey: "field.name",
      helpKey: "field.help",
      errorKey: "field.error",
      label: { "pt-PT": "Nome" },
      help: { "pt-PT": "Ajuda" },
      autocomplete: "name",
      inputmode: "text",
      required: true,
      validators: [{ id: "pt/name", version: 1 }],
      normalizer: { id: "pt/trim", version: 1 },
      reviewRole: "name",
      recommended: { reasonKey: "field.reason" },
      privacyClass: "identity",
      retention: "until-purge",
      options: [{ value: "a", labelKey: "field.a" }],
      documentTypes: [{ id: "cc", labelKey: "field.cc", shortLabelKey: "field.cc.short", validators: [] }],
      area: { catalog: "pt", level: "municipality", requiredAreaCode: "1106" },
      address: { parts: ["town"], towns: ["Lisboa"] },
    },
  ],
  adhesionDays: 30,
  petitionPublicKey: key,
  author: { accountId: key, credentialId: key, credentialPublicKey: key },
  undertaking: { version: "1", textHash: "0".repeat(64) },
  regionPack: { id: "pt", version: "1" },
  authorDetails: { name: "Autora", description: "", contactCommitment: "0".repeat(64) },
  contactOpening: { contact: "autora@example.org", salt: key },
};

describe("the petition document conforms to the store", () => {
  it("accepts nothing PostgreSQL would not hold as sent, in any text, key or identifier", () => {
    expect(parsePetitionDocument(petitionDocument)).toBeDefined();
    const unheldAccepted = [...variants(petitionDocument)].filter((input) => {
      const parsed = parsePetitionDocument(input);
      return parsed !== undefined && unheld(parsed);
    });
    expect(
      unheldAccepted.map((input) => JSON.stringify(input).match(/.{0,30}\\u(0000|d[89a-f]..).{0,10}/)?.[0]),
    ).toEqual([]);
  });
});

describe("shared field types", () => {
  it("takes a wrap for each passkey an account may hold, and no more", () => {
    const wraps = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`credential-${index}`, base64(300)]));
    expect(written.keyring.passkeyWraps.safeParse(wraps(MAX_CREDENTIALS_PER_ACCOUNT)).success).toBe(true);
    expect(written.keyring.passkeyWraps.safeParse(wraps(MAX_CREDENTIALS_PER_ACCOUNT + 1)).success).toBe(false);
  });
});
