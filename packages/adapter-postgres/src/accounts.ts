// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Accounts, credentials, keyrings, encrypted vault and draft blobs, and
 * optional public author profiles. Vault contents and private key material are encrypted;
 * account ids, credential metadata, revisions and public profiles remain visible to the server.
 */
import type {
  AccountRow,
  AccountStore,
  AuthorProfileRow,
  KeyringRow,
  KeyringWrite,
  CredentialRow,
} from "@petitions/core";
import { bytes, type SqlQueries, type Row } from "./connection.ts";

export function toCredential(row: Row): CredentialRow {
  return {
    id: row["id"] as string,
    accountId: row["accountId"] as string,
    publicKey: bytes(row["publicKey"]),
    counter: Number(row["counter"]),
    ...(row["counterAssertion"] ? { counterAssertion: bytes(row["counterAssertion"]) } : {}),
    transports: row["transports"] as string[],
    prfCapable: row["prfCapable"] as boolean,
    createdDay: row["createdDay"] as string,
  };
}

export function toProfile(row: Row): AuthorProfileRow {
  return {
    accountId: row["accountId"] as string,
    handle: row["handle"] as string,
    displayName: row["displayName"] as string,
    bio: row["bio"] as string,
    website: row["website"] as string,
    contact: (row["contact"] ?? "") as string,
    contactRelay: row["contactRelay"] as boolean,
    memberSince: row["memberSince"] as string,
  };
}

export function toKeyring(row: Row): KeyringRow {
  return {
    accountId: row["accountId"] as string,
    encryptedKeyring: bytes(row["encryptedKeyring"]),
    passkeyWraps: row["passkeyWraps"] as Record<string, string>,
    recovery: { wrap: row["recoveryWrap"] as string, publicKey: bytes(row["recoveryPublicKey"]) },
    writePublicKey: bytes(row["writePublicKey"]),
    updatedDay: row["updatedDay"] as string,
    revision: Number(row["revision"]),
  };
}

export function toAccount(row: Row): AccountRow {
  return {
    id: row["id"] as string,
    userHandle: bytes(row["userHandle"]),
    createdDay: row["createdDay"] as string,
  };
}

const blobTableIdentifier = (sql: SqlQueries, kind: "vault" | "draft") => sql(kind === "vault" ? "vaults" : "drafts");

/** SQL condition: every passkey wrap names a current credential of the account. */
const credentialWrapsExist = (sql: SqlQueries, accountId: string, wraps: string) => sql`not exists (
  select 1 from jsonb_object_keys(${wraps}::text::jsonb) as wrap(id)
  where not exists (select 1 from credentials where credentials.account_id = ${accountId} and credentials.id = wrap.id))`;

async function classifyKeyringCreateFailure(sql: SqlQueries, accountId: string): Promise<KeyringWrite> {
  const [existing] = await sql`select 1 from keyrings where account_id = ${accountId}`;
  return { ok: false, reason: existing ? "conflict" : "unknown-wrap" };
}

export function accountQueries(sql: SqlQueries): AccountStore {
  return {
    async insertAccount(row) {
      await sql`insert into accounts (id, user_handle, created_day) values (${row.id}, ${row.userHandle}, ${row.createdDay})`;
    },
    async getAccount(id) {
      const [row] = await sql<Row[]>`select * from accounts where id = ${id}`;
      return row ? toAccount(row) : undefined;
    },
    async lockAccount(id) {
      const [row] = await sql<Row[]>`select * from accounts where id = ${id} for update`;
      return row ? toAccount(row) : undefined;
    },
    async deleteAccount(id) {
      await sql`delete from accounts where id = ${id}`;
    },
    async insertDeletedAccount(accountMac) {
      await sql`insert into deleted_accounts (account_mac) values (${accountMac}) on conflict do nothing`;
    },
    async deletedAccountExists(accountMac) {
      const [row] = await sql`select 1 from deleted_accounts where account_mac = ${accountMac}`;
      return row !== undefined;
    },
    async countAccountsCreatedOn(day) {
      const [row] = await sql<
        { count: number }[]
      >`select count(*)::int as count from accounts where created_day = ${day}`;
      return row!.count;
    },
    async insertCredential(row) {
      await sql`insert into credentials (id, account_id, public_key, counter, counter_assertion, transports, prf_capable, created_day)
        values (${row.id}, ${row.accountId}, ${row.publicKey}, ${row.counter}, ${row.counterAssertion ?? null}, ${row.transports}, ${row.prfCapable}, ${row.createdDay})`;
    },
    async getCredential(id) {
      const [row] = await sql<Row[]>`select * from credentials where id = ${id}`;
      return row ? toCredential(row) : undefined;
    },
    async listCredentials(accountId) {
      return (await sql<Row[]>`select * from credentials where account_id = ${accountId} order by created_day`).map(
        toCredential,
      );
    },
    async acceptCredentialCounter(id, counter, assertion) {
      // Only upward: two logins verified at once must not write the counter back down, nor the lower one's
      // assertion over the higher one's. The one that lost the race passes only if it is the winner's assertion.
      const updated = await sql`update credentials set counter = ${counter}, counter_assertion = ${assertion}
        where id = ${id} and counter < ${counter}`;
      if (updated.count === 1) return true;
      const [same] = await sql`select 1 from credentials
        where id = ${id} and counter = ${counter} and (${counter} = 0 or counter_assertion = ${assertion})`;
      return same !== undefined;
    },
    async deleteCredential(id) {
      await sql`delete from credentials where id = ${id}`;
    },
    async getKeyring(accountId) {
      const [row] = await sql<Row[]>`select * from keyrings where account_id = ${accountId}`;
      return row ? toKeyring(row) : undefined;
    },
    async findKeyringByRecoveryKey(publicKey) {
      const [row] = await sql<Row[]>`select * from keyrings where recovery_public_key_digest = sha256(${publicKey})`;
      return row ? toKeyring(row) : undefined;
    },
    async createKeyring(row) {
      const wraps = JSON.stringify(row.passkeyWraps);
      const created =
        await sql`insert into keyrings (account_id, encrypted_keyring, passkey_wraps, recovery_wrap, recovery_public_key, write_public_key, updated_day, revision)
        select ${row.accountId}, ${row.encryptedKeyring}, ${wraps}::text::jsonb, ${row.recovery.wrap}, ${row.recovery.publicKey}, ${row.writePublicKey}, ${row.updatedDay}, ${row.revision}
        where ${credentialWrapsExist(sql, row.accountId, wraps)}
        on conflict (account_id) do nothing
        returning revision`;
      if (created.length === 1) return { ok: true, revision: row.revision };
      return classifyKeyringCreateFailure(sql, row.accountId);
    },
    async updateKeyring(accountId, expectedRevision, change) {
      const wraps = JSON.stringify(change.passkeyWraps ?? {});
      const [row] = await sql<Row[]>`update keyrings set
          encrypted_keyring = coalesce(${change.encryptedKeyring ?? null}::bytea, encrypted_keyring),
          passkey_wraps = passkey_wraps || ${wraps}::text::jsonb,
          recovery_wrap = coalesce(${change.recovery?.wrap ?? null}::text, recovery_wrap),
          recovery_public_key = coalesce(${change.recovery?.publicKey ?? null}::bytea, recovery_public_key),
          write_public_key = coalesce(${change.writePublicKey ?? null}::bytea, write_public_key),
          revision = revision + 1,
          updated_day = ${change.day}
        where account_id = ${accountId} and revision = ${expectedRevision} and ${credentialWrapsExist(sql, accountId, wraps)}
        returning revision`;
      if (row) return { ok: true, revision: Number(row["revision"]) };
      const [current] = await sql<Row[]>`select revision from keyrings where account_id = ${accountId}`;
      return {
        ok: false,
        reason: current && Number(current["revision"]) === expectedRevision ? "unknown-wrap" : "conflict",
      };
    },
    async removePasskeyWrap(accountId, credentialId, day) {
      await sql`update keyrings set passkey_wraps = passkey_wraps - ${credentialId}::text, revision = revision + 1, updated_day = ${day}
        where account_id = ${accountId}`;
    },
    async getBlob(kind, accountId, blobId) {
      const [row] = await sql<
        Row[]
      >`select data, revision from ${blobTableIdentifier(sql, kind)} where account_id = ${accountId} and blob_id = ${blobId}`;
      return row ? { data: bytes(row["data"]), revision: Number(row["revision"]) } : undefined;
    },
    async listBlobIds(kind, accountId) {
      const rows = await sql<
        Row[]
      >`select blob_id from ${blobTableIdentifier(sql, kind)} where account_id = ${accountId} order by blob_id`;
      return rows.map((row) => row["blobId"] as string);
    },
    async putBlob(kind, accountId, blobId, data, day, expected) {
      const target = blobTableIdentifier(sql, kind);
      if (expected === null || expected === "any") {
        const rows = await sql<Row[]>`insert into ${target} (account_id, blob_id, data, updated_day, revision)
          values (${accountId}, ${blobId}, ${data}, ${day}, nextval('blob_revisions'))
          on conflict (account_id, blob_id) do ${
            expected === "any"
              ? sql`update set data = excluded.data, updated_day = excluded.updated_day, revision = excluded.revision`
              : sql`nothing`
          }
          returning revision`;
        return rows[0] ? Number(rows[0]["revision"]) : undefined;
      }
      // Every write takes a new revision from one sequence, so a blob deleted and made again never repeats
      // one: a writer that read the earlier blob gets a conflict (001_release.sql).
      const [row] = await sql<
        Row[]
      >`update ${target} set data = ${data}, updated_day = ${day}, revision = nextval('blob_revisions')
        where account_id = ${accountId} and blob_id = ${blobId} and revision = ${expected}
        returning revision`;
      return row ? Number(row["revision"]) : undefined;
    },
    async deleteBlob(kind, accountId, blobId) {
      await sql`delete from ${blobTableIdentifier(sql, kind)} where account_id = ${accountId} and blob_id = ${blobId}`;
    },
    async getProfileByHandle(handle) {
      const [row] = await sql<Row[]>`select * from author_profiles where handle = ${handle}`;
      return row ? toProfile(row) : undefined;
    },
    async getProfileByAccount(accountId) {
      const [row] = await sql<Row[]>`select * from author_profiles where account_id = ${accountId}`;
      return row ? toProfile(row) : undefined;
    },
    async putProfile(row) {
      await sql`insert into author_profiles (account_id, handle, display_name, bio, website, contact, contact_relay, member_since)
        values (${row.accountId}, ${row.handle}, ${row.displayName}, ${row.bio}, ${row.website}, ${row.contact ?? ""},
          ${row.contactRelay}, ${row.memberSince})
        on conflict (account_id) do update set handle = excluded.handle, display_name = excluded.display_name,
          bio = excluded.bio, website = excluded.website, contact = excluded.contact,
          contact_relay = excluded.contact_relay`;
    },
    async deleteProfile(accountId) {
      await sql`delete from author_profiles where account_id = ${accountId}`;
    },
  };
}
