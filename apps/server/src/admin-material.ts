// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The administrator account's server-made keys: a keyring with no signing identity,
 * a recovery code and its wrap and verifier, and the keyring write key. Used by `pnpm admin:recovery-code`.
 */
import type { AdministratorMaterial } from "@petitions/core";
import {
  encryptKeyring,
  generateAccountMasterKey,
  generateRecoveryCode,
  keyringWriteKeyPair,
  parseRecoveryCode,
  randomBytes,
  recoveryAuthKeyPair,
  toBase64Url,
  wrapForRecovery,
} from "@petitions/crypto";

export async function createAdministratorMaterial(
  accountId: string,
): Promise<{ material: AdministratorMaterial; code: string }> {
  const amk = generateAccountMasterKey();
  const code = generateRecoveryCode();
  const codeBytes = parseRecoveryCode(code)!;
  let recoveryPrivateKey: Uint8Array | undefined;
  let writePrivateKey: Uint8Array | undefined;
  try {
    const encryptedKeyring = await encryptKeyring(amk, accountId, { version: 1, identitySecret: "", petitionKeys: {} });
    const recoveryWrap = await wrapForRecovery(codeBytes, amk, accountId);
    const recoveryKeys = await recoveryAuthKeyPair(codeBytes);
    recoveryPrivateKey = recoveryKeys.privateKey;
    const writeKeys = await keyringWriteKeyPair(amk, accountId);
    writePrivateKey = writeKeys.privateKey;
    return {
      code,
      material: {
        accountId,
        userHandle: randomBytes(32),
        encryptedKeyring,
        recovery: { wrap: toBase64Url(recoveryWrap), publicKey: recoveryKeys.publicKey },
        writePublicKey: writeKeys.publicKey,
      },
    };
  } finally {
    recoveryPrivateKey?.fill(0);
    writePrivateKey?.fill(0);
    codeBytes.fill(0);
    amk.fill(0);
  }
}
