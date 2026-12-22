// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * @petitions/adapter-smtp — the Mailer port over SMTP (nodemailer).
 *
 * Batching and delays happen in the core's sealed queue; this adapter only
 * delivers one message at a time. Messages carry no tracking headers and
 * no per-recipient identifiers beyond the address itself.
 */
import nodemailer from "nodemailer";
import { MailRejected, type MailMessage, type Mailer } from "@petitions/core";

/** An image an HTML part shows by its `cid:` address, attached to the message. */
export interface InlineImage {
  cid: string;
  filename: string;
  content: Uint8Array;
}

export interface SmtpOptions {
  url: string; // smtp://user:pass@host:587
  from: string;
  /** Images every HTML part may show (the site's logo), attached to each message that has one. */
  images?: readonly InlineImage[];
}

/**
 * How the relay is reached. Messages go one at a time over one kept connection, renewed every 100 messages,
 * and a relay that stops answering must fail a send within seconds, not after nodemailer's own minutes. And
 * `smtp://` alone sends in clear whenever STARTTLS is not offered (or is stripped on the way), so it is
 * required unless the relay is on this machine. A setting written in the URL itself
 * (`?requireTLS=false`, for a relay on a private network) still wins.
 */
export function smtpTransportOptions(url: string) {
  return {
    pool: true,
    maxConnections: 1,
    maxMessages: 100,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    requireTLS: !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname),
    url,
  };
}

/**
 * Whether a failed send is the relay refusing the recipient for good: a 5xx answer to `RCPT TO`. Only
 * that. A refused sender, a failed sign-in or a refused message body is about the site's own setup or
 * content, and would refuse every message alike, so those stay failures of the relay.
 */
export function isPermanentRecipientRejection(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, command, responseCode } = error as { code?: unknown; command?: unknown; responseCode?: unknown };
  return (
    code === "EENVELOPE" &&
    command === "RCPT TO" &&
    typeof responseCode === "number" &&
    responseCode >= 500 &&
    responseCode < 600
  );
}

/** An address object: nodemailer never re-parses one for display names, groups or lists, as it would a string. */
export interface SmtpAddress {
  name: string;
  address: string;
}

/** The message the mailer hands its transport: exactly the options `createSmtpMailer` fills in. */
export interface SmtpSendOptions {
  from: string;
  to: SmtpAddress;
  cc?: SmtpAddress[];
  subject: string;
  text: string;
  html?: string;
  attachments?: { cid: string; filename: string; content: Buffer; contentDisposition: "inline" }[];
  headers: Record<string, string>;
  /** No link or path in the message is fetched or read to build it. */
  disableUrlAccess: true;
  disableFileAccess: true;
}

/** What the mailer reads of a relay's answer: the recipients it refused, as addresses or address objects. */
export interface SmtpSendResult {
  rejected?: readonly (string | { address?: string })[];
}

/** The transport the mailer sends through: a nodemailer transport fits, and tests give one with no relay. */
export interface SmtpTransport {
  sendMail(options: SmtpSendOptions): Promise<SmtpSendResult>;
  close?(): void;
}

/** Whether a relay's answer lists `to` among the recipients it refused. */
function wasRecipientRejected(sent: SmtpSendResult, to: string): boolean {
  return (sent.rejected ?? []).some((entry) => {
    const address = typeof entry === "string" ? entry : entry.address;
    return address?.toLowerCase() === to.toLowerCase();
  });
}

export function createSmtpMailer(
  options: SmtpOptions,
  transport: SmtpTransport = nodemailer.createTransport(smtpTransportOptions(options.url)),
): Mailer {
  return {
    async send(message: MailMessage) {
      const sent = await send(message).catch((error: unknown) => {
        throw isPermanentRecipientRejection(error) ? new MailRejected("the relay refused the recipient") : error;
      });
      // With copies, the relay can refuse the main recipient and still take the message for the others: the
      // person it was for gets nothing, so that is a refusal too.
      if (wasRecipientRejected(sent, message.to)) throw new MailRejected("the relay refused the recipient");
    },
    close: () => transport.close?.(),
  };
  function send(message: MailMessage) {
    return transport.sendMail({
      from: options.from,
      to: { name: "", address: message.to },
      ...(message.cc?.length ? { cc: message.cc.map((address) => ({ name: "", address })) } : {}),
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
      ...(message.html && options.images?.length
        ? {
            attachments: options.images.map((image) => ({
              ...image,
              content: Buffer.from(image.content),
              contentDisposition: "inline" as const,
            })),
          }
        : {}),
      headers: { "Auto-Submitted": "auto-generated" },
      disableUrlAccess: true,
      disableFileAccess: true,
    });
  }
}

/** Development and end-to-end tests: keeps messages in memory instead of sending. */
export function createCaptureMailer(): Mailer & { messages: MailMessage[] } {
  const messages: MailMessage[] = [];
  return {
    messages,
    async send(message) {
      messages.push(message);
    },
  };
}
