// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Passkey-signed actions: a fresh nonce, one prompt bound to the action, one request; and the control around them. */
import type { Translator } from "@petitions/core/i18n";
import { fromBase64Url } from "@petitions/crypto";
import { errorMessage, post } from "../site/api.ts";
import { status, withBusy, type Busy } from "../site/dom.ts";
import { loadedPageData } from "../site/page.ts";
import { getAssertion } from "./webauthn.ts";

/** Posts `body` to `path` with a fresh nonce from `noncePath` and the passkey's answer to `challenge(nonce)`. */
export async function signedPost<T>(
  path: string,
  body: object,
  challenge: (nonce: Uint8Array) => Promise<Uint8Array>,
  noncePath = `${path}/nonce`,
): Promise<T> {
  const { nonce } = await post<{ nonce: string }>(noncePath, {});
  const assertion = await getAssertion(await challenge(fromBase64Url(nonce)), loadedPageData()!.rpId);
  return post<T>(path, { ...body, nonce, assertion: assertion.response });
}

/** Shows the page again from the site once the message of a finished action has been read. */
export const reloadSoon = (): void => void setTimeout(() => location.reload(), 800);

/**
 * Runs `action` from `controls`, busy until it ends: a second press meanwhile does nothing, and a question the
 * action asks first (answered no, it returns before changing anything) is asked once. A failure shows in the
 * status line `statusId`. Resolves true when the action finished.
 */
export function runSignedAction(
  controls: Busy | readonly Busy[],
  t: Pick<Translator, "t">,
  action: () => Promise<unknown>,
  statusId?: string,
): Promise<boolean | undefined> {
  return withBusy(controls, async () => {
    try {
      await action();
      return true;
    } catch (error) {
      status(errorMessage(error, t), "error", statusId);
      return false;
    }
  });
}
