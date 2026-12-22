// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

import { describe, expect, it } from "vitest";
import nodemailer from "nodemailer";
import { MailRejected } from "@petitions/core";
import {
  createSmtpMailer,
  isPermanentRecipientRejection,
  smtpTransportOptions,
  type SmtpSendOptions,
} from "../src/index.ts";

describe("how the SMTP relay is reached", () => {
  const effective = (url: string) =>
    nodemailer.createTransport(smtpTransportOptions(url)).options as Record<string, unknown>;

  it("requires TLS unless the relay is on this machine or the URL says otherwise", () => {
    expect(effective("smtp://user:secret@mail.example.org:587")).toMatchObject({ requireTLS: true, port: 587 });
    expect(effective("smtps://mail.example.org:465")).toMatchObject({ secure: true });
    for (const local of ["smtp://localhost:1025", "smtp://127.0.0.1:1025", "smtp://[::1]:1025"])
      expect(effective(local)).toMatchObject({ requireTLS: false });
    expect(effective("smtp://relay.internal:25?requireTLS=false")).toMatchObject({ requireTLS: false });
  });
});

describe("which failures are about one recipient", () => {
  it("is a 5xx answer to RCPT TO, and nothing that would refuse every message", () => {
    expect(isPermanentRecipientRejection({ code: "EENVELOPE", command: "RCPT TO", responseCode: 550 })).toBe(true);
    for (const other of [
      { code: "EENVELOPE", command: "RCPT TO", responseCode: 451 },
      { code: "EENVELOPE", command: "MAIL FROM", responseCode: 550 },
      { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 },
      { code: "EMESSAGE", command: "DATA", responseCode: 554 },
      { code: "ETIMEDOUT" },
      new Error("socket closed"),
      undefined,
    ])
      expect(isPermanentRecipientRejection(other)).toBe(false);
  });
});

describe("a message with copies", () => {
  it("is refused when the relay refuses its main recipient, though it took the copies", async () => {
    const relay = (rejected: string[]) => ({
      sendMail: async () => ({ accepted: ["copy@example.org"], rejected }),
    });
    const message = { to: "Signer@example.org", cc: ["copy@example.org"], subject: "s", text: "t" };
    const options = { url: "smtp://127.0.0.1:9", from: "site@example.org" };
    await expect(createSmtpMailer(options, relay(["signer@example.org"])).send(message)).rejects.toBeInstanceOf(
      MailRejected,
    );
    await expect(createSmtpMailer(options, relay([])).send(message)).resolves.toBeUndefined();
  });
});

describe("the site's inline images", () => {
  it("travel with every message that has an HTML part, as inline attachments", async () => {
    const sent: SmtpSendOptions[] = [];
    const relay = { sendMail: async (options: SmtpSendOptions) => (sent.push(options), {}) };
    const image = { cid: "logo", filename: "logo.png", content: new Uint8Array([1, 2, 3]) };
    const mailer = createSmtpMailer({ url: "smtp://127.0.0.1:9", from: "site@example.org", images: [image] }, relay);
    await mailer.send({ to: "a@example.org", subject: "s", text: "t", html: '<img src="cid:logo">' });
    await mailer.send({ to: "a@example.org", subject: "s", text: "t" });
    expect(sent[0]!.attachments).toEqual([
      { cid: "logo", filename: "logo.png", content: Buffer.from([1, 2, 3]), contentDisposition: "inline" },
    ]);
    expect(sent[1]!.attachments).toBeUndefined();
  });
});
