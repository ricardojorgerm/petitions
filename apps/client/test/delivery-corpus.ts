// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signers and forms a delivered list must print readably: from one field to the most a petition may ask, long and
 * non-Latin names, and identity document numbers of up to 20 characters. Plain data, for the Node tests and the
 * browser spec alike.
 */
import type { FieldDefinition } from "@petitions/core";
import { CHARACTER_LIMITS } from "@petitions/core/field-model";
import { FIELD_CATALOG } from "@petitions/region-pt";
import { EMAIL_FIELD } from "./email-field.ts";

/** An author's own field, labelled in English and Portuguese. */
const custom = (id: string, type: FieldDefinition["type"], en: string, pt: string): FieldDefinition => ({
  id,
  type,
  label: { en, "pt-PT": pt },
  required: false,
  validators: [],
  reviewRole: "none",
  privacyClass: "other",
  retention: "until-purge",
});

/** The most fields a petition may ask, in the order a form would list them: the two fundamental ones first. */
export const FIELDS: FieldDefinition[] = [
  ...FIELD_CATALOG,
  EMAIL_FIELD,
  custom("profession", "text", "Profession", "Profissão"),
  custom("workplace", "text", "Workplace or school", "Local de trabalho ou escola"),
  custom("phone", "text", "Phone", "Telefone"),
  custom("household", "number", "People in the household", "Pessoas no agregado familiar"),
  custom("nationality", "country", "Nationality", "Nacionalidade"),
  custom("contact", "select", "Preferred contact", "Contacto preferido"),
  custom("member", "declaration", "I am a member of the association", "Sou sócio da associação"),
  custom("arrival", "date", "Date of arrival", "Data de chegada"),
  custom("parish", "text", "Parish of residence", "Freguesia de residência"),
  custom("languages", "text", "Languages spoken", "Línguas faladas"),
  custom("school", "text", "Children's school", "Escola dos filhos"),
  custom("notes", "text", "Notes", "Observações"),
  custom("volunteer", "declaration", "I can volunteer", "Posso ser voluntário"),
];
export const fieldsOf = (count: number) => FIELDS.slice(0, count);

/** The longest name a form accepts. */
export const NAME_LIMIT = CHARACTER_LIMITS.personName;

/** A name of `length` characters, from Portuguese name words. */
const longName = (length: number) => {
  const words = "Maria Conceição Albuquerque Vasconcelos Magalhães Meneses Nogueira Teixeira Gonçalves Pereira Sousa";
  let name = "Ana";
  for (let index = 0; name.length < length; index++) name += ` ${words.split(" ")[index % 11]}`;
  return name.slice(0, length).trimEnd().padEnd(length, "a");
};

/**
 * Long real Spanish, Mexican, Venezuelan, Catalan and Portuguese full names (birth and baptismal names of public
 * figures), the longest at the limit.
 */
const SPANISH_NAMES = [
  "Diego María de la Concepción Juan Nepomuceno Estanislao de la Rivera y Barrientos Acosta y Rodríguez",
  "María del Rosario Cayetana Alfonsa Victoria Eugenia Francisca Fitz-James Stuart y de Silva",
  "Miguel Gregorio Antonio Ignacio Hidalgo y Costilla Gallaga Mandarte Villaseñor",
  "Simón José Antonio de la Santísima Trinidad Bolívar y Palacios Ponte y Blanco",
  "Felipe Juan Pablo Alfonso de Todos los Santos de Borbón y Grecia",
  "Juan Carlos Alfonso Víctor María de Borbón y Borbón-Dos Sicilias",
  "Francisco Paulino Hermenegildo Teódulo Franco Bahamonde",
  "Federico del Sagrado Corazón de Jesús García Lorca",
  "Salvador Domingo Felipe Jacinto Dalí i Domènech",
  "Gabriel José de la Concordia García Márquez",
  "Carlos Fitz-James Stuart y Martínez de Irujo",
  "Antoni Plàcid Guillem Gaudí i Cornet",
];

/** Names a list must print in full: long, accented, in capitals, in other scripts, with marks and pictures. */
const NAMES = [
  "Ana Silva",
  longName(NAME_LIMIT),
  longName(NAME_LIMIT).toUpperCase(),
  ...SPANISH_NAMES,
  SPANISH_NAMES[0]!.toUpperCase(),
  "Maria da Conceição Mónica Gonçalves Pereira de Sousa e Albuquerque",
  "Ana Margarida de Sá Nogueira Pinto Vasconcelos Teixeira de Magalhães e Meneses",
  "JOÃO PEDRO DE ALBUQUERQUE MASCARENHAS WANDERLEY",
  "Nguyễn Thị Ánh".normalize("NFD"),
  "José Ñúñez-Øster O'Brien",
  "محمد بن عبد الله بن عبد المطلب الهاشمي القرشي",
  "אברהם בן יצחק אבן עזרא",
  "Γεώργιος Παπαδόπουλος-Αντωνίου",
  "Александр Сергеевич Пушкин-Гончаров",
  "सत्यनारायण शर्मा",
  "முத்துலட்சுமி ரெட்டி",
  "สมชาย ใจดี",
  "欧阳娜娜",
  "山田 太郎",
  "김민준",
  "Ana 👩‍👩‍👧 Costa",
];

/** Identity document numbers of 1 to 20 Latin letters and digits, the widest letter included. */
const NUMBERS = [
  "1",
  "123456789ZZ1",
  "12345678 9 ZZ1",
  "11010519491231002X",
  "GODE561231HDFRRN09",
  "12345678901234567890",
  "W".repeat(20),
  "AB1234567",
];
const DOCUMENT_TYPES = ["cc", "bi", "passport", "residence", "other"];

export interface Signer {
  values: Record<string, unknown>;
  /** The member's identity in the petition: a withdrawal names it. */
  nullifier: string;
}

const signer = (index: number, name: string, number: string): Signer => {
  const type = DOCUMENT_TYPES[index % DOCUMENT_TYPES.length]!;
  return {
    nullifier: String(100 + index),
    values: {
      fullName: name,
      identityDocument: {
        type,
        number,
        ...(type === "other" ? { typeName: "Carteira profissional de jornalista" } : {}),
      },
      birthDate: "1980-02-29",
      electoralNumber: String(12_345 + index),
      electoralLocation: "110654",
      postalAddress: "Rua Augusta, 100, 3.º esquerdo\n1100-053 Lisboa\nPortugal",
      email: `signer.${index}.albuquerque-vasconcelos@example.pt`,
      profession: "Professora de matemática do ensino secundário",
      workplace: "Escola Secundária de Camões",
      phone: "+351 912 345 678",
      household: "4",
      nationality: "PT",
      contact: "email",
      member: true,
      arrival: "2019-09-01",
      parish: "Santa Maria Maior",
      languages: "Português, English, Français",
      school: "Escola Básica n.º 1 de Lisboa",
      notes: "Disponível ao fim de semana",
      volunteer: true,
    },
  };
};

/** Signers whose rows every list prints; their documents repeat, which review only flags. */
export const SIGNERS = NAMES.map((name, index) => signer(index, name, NUMBERS[index % NUMBERS.length]!));
/** Signers who withdrew: only their row's number and the notice are printed. */
export const WITHDRAWN = ["Retirada Primeira Pessoa", "Retirado Segundo Signatário", "Retirada Terceira"].map(
  (name, index) => signer(90 + index, name, `WD${String(index).padStart(7, "0")}`),
);

/** A field's column heading in `locale`: a catalog field's message, or an author's field's own text. */
export const labelOf = (field: FieldDefinition, locale: string, messages: Record<string, string>): string =>
  field.labelKey ? messages[field.labelKey]! : (field.label![locale] ?? Object.values(field.label!)[0]!);

/** What a field prints for a signer: a document as its type's short name, its number and any document's name. */
export function printedValue(
  field: FieldDefinition,
  values: Record<string, unknown>,
  messages: Record<string, string>,
): string {
  const value = values[field.id];
  if (field.type === "identityDocument") {
    const { type, number, typeName } = value as { type: string; number: string; typeName?: string };
    return [messages[`pt.documents.${type}.short`], number, typeName].filter(Boolean).join(" ");
  }
  return value === true ? "✓" : String(value);
}
