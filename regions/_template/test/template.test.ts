// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { isValidBrazilianCpf, isValidSpanishDni, spanishDni, brazilianCpf, templateRegion } from "../src/index.ts";

describe("example validators", () => {
  const documentField = templateRegion.registry.fieldCatalog().find((field) => field.id === "identityDocument")!;
  it("Spanish DNI and NIE", () => {
    expect(isValidSpanishDni("12345678Z")).toBe(true);
    expect(isValidSpanishDni("12345678-z")).toBe(true);
    expect(isValidSpanishDni("12345678A")).toBe(false);
    expect(isValidSpanishDni("X1234567L")).toBe(true);
    expect(isValidSpanishDni("1234")).toBe(false);
    expect(spanishDni.validate({ type: "dni", number: "12345678Z" }, documentField)).toEqual({
      valid: true,
    });
    expect(spanishDni.validate("1", documentField).valid).toBe(false);
  });
  it("Brazilian CPF", () => {
    expect(isValidBrazilianCpf("529.982.247-25")).toBe(true);
    expect(isValidBrazilianCpf("529.982.247-24")).toBe(false);
    expect(isValidBrazilianCpf("111.111.111-11")).toBe(false);
    expect(isValidBrazilianCpf("123")).toBe(false);
    expect(brazilianCpf.validate("52998224725", documentField)).toEqual({ valid: true });
    expect(brazilianCpf.validate("1", documentField).valid).toBe(false);
  });
  it("the synthetic region resolves its own plugins", () => {
    expect(templateRegion.registry.validator({ id: "es/dni", version: 1 })).toBe(spanishDni);
    expect(
      templateRegion.registry.validator({
        id: "pt/cartao-cidadao",
        version: 1,
      }),
    ).toBeUndefined();
  });
});
