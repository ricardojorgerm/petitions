// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import { emailQuotaBucket } from "../src/services/membership/tickets.ts";

describe("the email quota bucket", () => {
  it("joins the spellings that reach one mailbox under the common conventions", () => {
    const key = emailQuotaBucket("a@example.pt");
    for (const spelling of ["a+1@example.pt", " A+2@EXAMPLE.PT ", "a+x+y@example.pt"])
      expect(emailQuotaBucket(spelling)).toBe(key);
    expect(emailQuotaBucket("a.b@gmail.com")).toBe(emailQuotaBucket("ab@googlemail.com"));
    expect(emailQuotaBucket("A.B+news@GMail.com")).toBe("ab@gmail.com");
  });

  it("keeps dots elsewhere, and puts international domains in ASCII", () => {
    expect(emailQuotaBucket("a.b@example.pt")).not.toBe(emailQuotaBucket("ab@example.pt"));
    expect(emailQuotaBucket("rui@exemplo-ção.pt")).toBe("rui@xn--exemplo-o-s2a7b.pt");
    expect(emailQuotaBucket("rui@xn--exemplo-o-s2a7b.pt")).toBe("rui@xn--exemplo-o-s2a7b.pt");
  });

  it("has no bucket for an address at a number instead of a domain name", () => {
    for (const address of ["a@1.2.3.4", "a@1.2", "a@example.123"]) expect(emailQuotaBucket(address)).toBeUndefined();
    expect(emailQuotaBucket("a@example.c1")).toBe("a@example.c1");
  });
});
