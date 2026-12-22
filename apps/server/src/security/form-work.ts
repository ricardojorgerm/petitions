// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Signed challenges for the proof of work in front of the contact forms and the API's anonymous writes. Nothing
 * about a visitor is stored: a challenge is its minute, its bits, a salt and a MAC with the address it is for, so
 * a solution opens only that route, for a few minutes. It makes harvesting cost something; it authorises nothing.
 */
import { scrypt, timingSafeEqual } from "node:crypto";
import { epochMinutes, ok, type CoreContext } from "@petitions/core";
import { toBase64Url, utf8 } from "@petitions/crypto/primitives";
import { FORM_WORK, meetsWork, parseWork } from "@petitions/crypto/work";
import { actualNow } from "../http.ts";
import type { RateVerdict } from "./rate-limit.ts";

/** Long enough to read the page before pressing its button; short enough that solutions kept in stock go stale. */
const VALID_MINUTES = 5;
/** The API's spent challenges kept at once (about 100 bytes each); beyond it, new ones are refused until some expire. */
const MAX_SPENT = 100_000;

/** Where a challenge is issued or checked: its secrets, and the real clock (`actualNow`). */
type WorkDependencies = Parameters<typeof actualNow>[0];
const minuteNow = (dependencies: WorkDependencies) => epochMinutes(actualNow(dependencies));

const sign = async (context: CoreContext, action: string, issued: string) =>
  Buffer.from(await context.secretBox.mac("form-work", utf8(`${action}|${issued}`)));

const { N, r, p, dkLen } = FORM_WORK;
const work = (challenge: string, counter: string) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(challenge, counter, dkLen, { N, r, p }, (error, key) => (error ? reject(error) : resolve(key))),
  );

/**
 * The bits a client owes: the site's setting plus one per step of its rate ladder (`verdict`), up to 4 (16 tries:
 * about 0.25 s in a desktop browser, 1-1.5 s on a slow phone). Never below the setting.
 */
export const workBits = ({ context }: WorkDependencies, verdict: RateVerdict) => {
  const base = context.config.rateLimits.proofOfWorkBits;
  return base && Math.max(base, Math.min(4, base + (verdict.ok ? verdict.value : 0)));
};

/** A fresh challenge for the form or API route at `action`, at the bits the client's `verdict` owes. */
export async function workChallenge(dependencies: WorkDependencies, action: string, verdict: RateVerdict = ok(0)) {
  const { context } = dependencies;
  const issued = `${minuteNow(dependencies)}.${workBits(dependencies, verdict)}.${toBase64Url(context.random.bytes(12))}`;
  return `${issued}.${toBase64Url(await sign(context, action, issued))}`;
}

/**
 * The API's spent challenges, by MAC and issue minute, nothing else. A challenge counts as spent only once its one
 * scrypt passed, so a wrong counter spends nothing. One process's memory: another replica would accept it again.
 */
export function spentChallenges() {
  const spent = new Map<number, Set<string>>();
  const checking = new Set<string>();
  let size = 0;
  return {
    /** False when `mac` is spent, being checked, or the set is full. */
    hold(mac: string, issued: number, now: number): boolean {
      for (const [minute, macs] of spent)
        if (now - minute > VALID_MINUTES) {
          size -= macs.size;
          spent.delete(minute);
        }
      if (checking.has(mac) || spent.get(issued)?.has(mac) || size + checking.size >= MAX_SPENT) return false;
      checking.add(mac);
      return true;
    },
    release(mac: string, issued: number, passed: boolean): void {
      checking.delete(mac);
      if (!passed) return;
      spent.set(issued, (spent.get(issued) ?? new Set()).add(mac));
      size++;
    },
  };
}

/**
 * Whether `challenge` was issued for `action` in the last few minutes, at the bits `verdict` owes now (an easier,
 * older one is refused), and `counter` solves it. Always true when the setting is 0. The MAC, the age and
 * `beforeWork` (the API's rate check) come first, so only a genuine challenge costs the one scrypt (about 12 ms,
 * 8 MB, off the event loop). With `spent`, a solution opens once.
 */
export async function workDone(
  dependencies: WorkDependencies,
  action: string,
  {
    challenge,
    counter,
    verdict,
    beforeWork = () => true,
    spent,
  }: {
    challenge: unknown;
    counter: unknown;
    verdict: RateVerdict;
    beforeWork?: () => boolean;
    spent?: ReturnType<typeof spentChallenges>;
  },
): Promise<boolean> {
  const { context } = dependencies;
  if (context.config.rateLimits.proofOfWorkBits === 0) return true;
  if (typeof challenge !== "string" || typeof counter !== "string" || !/^\d{1,12}$/.test(counter)) return false;
  const parsed = parseWork(challenge);
  if (!parsed || parsed.bits < workBits(dependencies, verdict)) return false;
  const now = minuteNow(dependencies);
  const age = now - parsed.minute;
  const expected = await sign(context, action, parsed.issued);
  if (!(age >= 0 && age <= VALID_MINUTES && timingSafeEqual(Buffer.from(parsed.mac, "base64url"), expected)))
    return false;
  if (!beforeWork() || (spent && !spent.hold(parsed.mac, parsed.minute, now))) return false;
  let passed = false;
  try {
    return (passed = meetsWork(await work(challenge, counter), parsed.bits));
  } finally {
    spent?.release(parsed.mac, parsed.minute, passed);
  }
}
