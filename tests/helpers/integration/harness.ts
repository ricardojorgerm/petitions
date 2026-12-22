// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Core test harness: real PostgreSQL storage, a controllable clock, a fake
 * passkey verifier (assertions are `{ credentialId, challenge }` objects),
 * and a minimal field registry.
 */
import {
  additionalData,
  aeadDecrypt,
  aeadEncrypt,
  hmacSha256,
  randomBytes,
  randomInteger,
  toBase64Url,
} from "@petitions/crypto";
import { blindSignTicket } from "@petitions/crypto/ticket-signing";
import { createTestDatabase, type TestDatabase } from "@petitions/adapter-postgres/testing";
import {
  ok,
  err,
  bootSettings,
  createSettingsCell,
  PublicEpochCache,
  directIntake,
  flushLogs,
  parseSiteConfig,
  withSettings,
  type ChallengeClaim,
  type CoreContext,
  type FieldDefinition,
  fieldKinds,
  type FieldRegistry,
  type RuntimeSettings,
  type SiteConfigInput,
  type ValidatorPlugin,
} from "@petitions/core";

/** The claim of an administrator's service called directly: no passkey prompt, so no challenge to use up. */
export const noChallenge: ChallengeClaim = async () => true;

export class TestClock {
  current: Date;
  constructor(iso = "2026-10-25T10:00:00Z") {
    this.current = new Date(iso);
  }
  now(): Date {
    return new Date(this.current);
  }
  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000);
  }
  advanceDays(days: number): void {
    this.advanceMinutes(days * 1440);
  }
}

export const nonEmptyValidator: ValidatorPlugin = {
  id: "test/non-empty",
  version: 1,
  strength: "none",
  severity: "block",
  appliesTo: ["personName", "text", "identityDocument"],
  validate: (value) =>
    (typeof value === "string" ? value.trim() : typeof value === "object" ? value.number.trim() : "x")
      ? { valid: true }
      : { valid: false, errorKey: "field.empty" },
};

export const testFields: FieldDefinition[] = [
  {
    id: "fullName",
    type: "personName",
    labelKey: "fields.fullName",
    required: true,
    validators: [{ id: "test/non-empty", version: 1 }],
    reviewRole: "name",
    privacyClass: "identity",
    retention: "until-purge",
  },
];

const testKinds = fieldKinds();
export const testRegistry: FieldRegistry = {
  fieldCatalog: () => testFields,
  kind: (type) => (Object.hasOwn(testKinds, type) ? testKinds[type as keyof typeof testKinds] : undefined),
  validator: (reference) =>
    reference.id === nonEmptyValidator.id && reference.version === 1 ? nonEmptyValidator : undefined,
  normalizer: () => undefined,
};

export const TEST_UNDERTAKING = "Aceito usar os dados só para entregar a petição.";

export interface FakeCredential {
  credentialId: string;
  accountId: string;
  publicKey: Uint8Array;
}

export interface TestHarness {
  context: CoreContext;
  region: TestRegion;
  clock: TestClock;
  database: TestDatabase;
  credentials: Map<string, FakeCredential>;
  fakeAssertion(credentialId: string, challenge: Uint8Array): unknown;
  /** Moves to the start of the next slot and appends the closed slots to the logs, as the scheduler does. */
  closeSlot(): Promise<void>;
  /** Adopts the settings in force with `change` applied, as a new epoch or an administrator's change would. */
  changeSettings(change: Partial<RuntimeSettings>): void;
  close(): Promise<void>;
}

export function testConfig(overrides: Partial<SiteConfigInput> = {}) {
  return parseSiteConfig({
    site: {
      name: "Petições (teste)",
      origin: "https://peticoes.test",
      rpId: "peticoes.test",
      region: "pt",
      locales: ["pt-PT", "en"],
      defaultLocale: "pt-PT",
    },
    undertakingVersion: "pt-1",
    windows: {},
    retention: {},
    submission: { responseFloorMilliseconds: 0 },
    anonymityFloor: 3,
    ...overrides,
    // Off unless a test asks for it: the proof of work has tests of its own (apps/server/test/form-work.test.ts).
    rateLimits: { proofOfWorkBits: 0, ...overrides.rateLimits },
  });
}

export interface TestRegion {
  id: string;
  version: string;
  undertakingVersion: string;
  undertakingText: string;
  registry: FieldRegistry;
  fields: FieldDefinition[];
}

export const PT_TEST_REGION: TestRegion = {
  id: "pt",
  version: "1.0.0",
  undertakingVersion: "pt-1",
  undertakingText: TEST_UNDERTAKING,
  registry: testRegistry,
  fields: testFields,
};

export async function createHarness(
  overrides: Partial<SiteConfigInput> = {},
  region: TestRegion = PT_TEST_REGION,
): Promise<TestHarness> {
  const database = await createTestDatabase();
  const clock = new TestClock();
  const credentials = new Map<string, FakeCredential>();
  const boxKey = randomBytes(32);
  const config = testConfig(overrides);
  const context: CoreContext = {
    // A test that runs split storage sets the split publication's intake in its place.
    intake: directIntake,
    config,
    ...createSettingsCell(bootSettings(config)),
    storage: database.storage,
    publicEpochs: new PublicEpochCache(),
    clock,
    random: {
      bytes: randomBytes,
      uuid: () => crypto.randomUUID(),
      integer: randomInteger,
    },
    registry: region.registry,
    secretBox: {
      seal: (plaintext, label) => aeadEncrypt(boxKey, plaintext, additionalData("test-box", label)),
      open: (sealed, label) => aeadDecrypt(boxKey, sealed, additionalData("test-box", label)),
      mac: (label, data) => hmacSha256(boxKey, new Uint8Array([...new TextEncoder().encode(label), ...data])),
      blindSign: async (sealedKey, label, blinded) =>
        blindSignTicket(await aeadDecrypt(boxKey, sealedKey, additionalData("test-box", label)), blinded),
    },
    assertions: {
      async verifyAssertion(response, expectedChallenge) {
        const assertion = response as {
          credentialId?: string;
          challenge?: string;
        };
        const credential = assertion.credentialId ? credentials.get(assertion.credentialId) : undefined;
        if (!credential || assertion.challenge !== toBase64Url(expectedChallenge)) return err("assertion-invalid");
        return ok({
          accountId: credential.accountId,
          credentialId: credential.credentialId,
          credentialPublicKey: credential.publicKey,
          evidence: {
            authenticatorData: "",
            clientDataJSON: assertion.challenge,
            signature: "",
            credentialId: credential.credentialId,
          },
        });
      },
    },
    regionPack: {
      id: region.id,
      version: region.version,
      undertakingText: (version) => (version === region.undertakingVersion ? region.undertakingText : undefined),
      defaultExemptDomains: ["webmail.test"],
      timeZone: "UTC",
    },
    renderConfirmationEmail: (link) => ({
      subject: "Confirme a sua assinatura",
      text: `Abra esta ligação: ${link}`,
    }),
  };
  return {
    context,
    region,
    clock,
    database,
    credentials,
    closeSlot: async () => {
      const slotMinutes = context.settings().slotMinutes;
      clock.advanceMinutes(slotMinutes - ((clock.now().getTime() / 60_000) % slotMinutes));
      await flushLogs(context);
    },
    changeSettings: (change) => context.adoptSettings(withSettings(context.settings(), change)),
    fakeAssertion: (credentialId, challenge) => ({
      credentialId,
      challenge: toBase64Url(challenge),
    }),
    close: () => database.drop(),
  };
}

/** The `data` of every logged transparency entry of `kind` (of `petitionId`, when given), in log order. */
export async function logged<Data = Record<string, unknown>>(
  harness: Pick<TestHarness, "context">,
  kind: string,
  petitionId?: string,
): Promise<Data[]> {
  return (await harness.context.storage.listTransparency(0, 10_000))
    .filter((row) => row.kind === kind && (petitionId === undefined || row.petitionId === petitionId))
    .map((row) => (JSON.parse(row.payload) as { data: Data }).data);
}
