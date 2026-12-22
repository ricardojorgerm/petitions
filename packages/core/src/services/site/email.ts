// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Batched, generic confirmation emails. Messages wait in a queue sealed with the server secret box and are sent in
 * batch slots after a random delay; each row is deleted right after sending. A batch claims its rows until a sending
 * moment at least five minutes on, so other servers skip them; a row not sent by then is due again at that moment,
 * until it expires and is deleted unsent (`alertWhenRelayDown` tells the operator). Several failures in a row are the
 * relay, not the messages, so the batch stops; a recipient the relay refuses for good is deleted, not kept to fail on
 * every tick. The email never names the petition.
 */
import { fromUtf8 } from "@petitions/crypto/primitives";
import type { CoreContext } from "../../context.ts";
import { ceilToSlot, minutesFrom } from "../../dates.ts";
import { MailRejected, type Mailer, type MailMessage } from "../../ports.ts";

/** Consecutive failed sends after which the relay itself is taken to be down. */
const RELAY_DOWN_AFTER = 3;
const CLAIM_MINUTES = 5;

/**
 * Consecutive failed sends: after `RELAY_DOWN_AFTER` of them the relay itself is taken to be down. A recipient
 * the relay refuses for good is not one: the relay answered.
 */
function relayHealth() {
  let failedInARow = 0;
  return {
    sent() {
      failedInARow = 0;
    },
    failed(error: unknown) {
      failedInARow = error instanceof MailRejected ? 0 : failedInARow + 1;
    },
    down: () => failedInARow >= RELAY_DOWN_AFTER,
  };
}

/**
 * The mailer, telling the operator once when the relay is taken to be down: the error's code alone, and
 * nothing more until a send goes through and the relay fails again.
 */
export function alertWhenRelayDown(mailer: Mailer, alert: (line: string) => void): Mailer {
  const health = relayHealth();
  return {
    async send(message) {
      try {
        await mailer.send(message);
        health.sent();
      } catch (error) {
        const wasDown = health.down();
        health.failed(error);
        const code = (error as { code?: unknown }).code;
        if (!wasDown && health.down())
          alert(`mail-relay-down error=${typeof code === "string" && /^[A-Z_]+$/.test(code) ? code : "unknown"}`);
        throw error;
      }
    },
  };
}

/** Sends a batch of due messages, checking `stopped` before each one. */
export async function sendDueEmails(context: CoreContext, mailer: Mailer, stopped = () => false): Promise<number> {
  const claimed = context.clock.now();
  const until = ceilToSlot(minutesFrom(claimed, CLAIM_MINUTES), context.settings().slotMinutes);
  const due = await context.storage.claimDueEmails(claimed, 500, until);
  // Half the shortest claim leaves the message in flight time to finish before another server may take it.
  const sendUntil = minutesFrom(claimed, CLAIM_MINUTES / 2);
  // Shuffle within the batch so send order does not mirror request order.
  for (let index = due.length - 1; index > 0; index--) {
    const swap = context.random.integer(0, index);
    [due[index], due[swap]] = [due[swap]!, due[index]!];
  }
  let sent = 0;
  const health = relayHealth();
  for (const row of due) {
    if (health.down() || stopped() || context.clock.now() > sendUntil) break;
    let message: MailMessage | undefined;
    try {
      message = JSON.parse(fromUtf8(await context.secretBox.open(row.sealedMessage, "email-queue"))) as MailMessage;
    } catch {
      // Sealed under another server secret: it can never be sent, and must not stop the batch.
    }
    // Nor is one that expired while the sends before it ran: the batch was read before them.
    if (!message || row.expiresAt <= context.clock.now()) {
      await context.storage.deleteEmail(row.id);
      continue;
    }
    try {
      await mailer.send(message);
    } catch (error) {
      health.failed(error);
      // A refused recipient has nowhere to go. Any other failed row waits out its claim; one failing message
      // must not hold back the rest of the batch.
      if (error instanceof MailRejected) await context.storage.deleteEmail(row.id);
      continue;
    }
    health.sent();
    await context.storage.deleteEmail(row.id);
    sent++;
  }
  return sent;
}
