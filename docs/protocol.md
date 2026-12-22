# Protocol

This document defines the messages, hashes and keys. The [architecture](architecture.md) covers storage and program flow.

`H` is SHA-256, `L(x)` is `petitions/x/v1`, `‖` joins length-prefixed parts (`labelledHash`) and `JCS` is canonical JSON. See [derivations](../packages/crypto/src/protocol/protocol.ts) and [test vectors](../packages/crypto/test/vectors.json).

## 1. Labels and values

- **Admission** — `H(L(admission) ‖ epochId ‖ commitment ‖ salt)` uses 32 random salt bytes and the epoch's admission key.
- **Ticket** — `H(L(ticket-v2) ‖ epochId ‖ salt)` names no petition. `L(msg-sign)` binds the token, version and ciphertext to the submission proof.
- **Allowance** — Device slot `s` uses scope `H(L(scope-allowance) ‖ epochId ‖ s)` and message `H(L(msg-allowance) ‖ epochId ‖ s ‖ batchHash)`. `allowanceBatchHash` applies SHA-256 to the ordered concatenation of fixed-length blinded tickets without length prefixes. The nullifier is a weekly slot tag unrelated to petition tags.
- **Report** — Account slot `n` below `reportsPerAccountPerDay` uses scope `H(L(scope-report) ‖ day ‖ n)` and message `H(L(msg-report) ‖ slug ‖ reason ‖ details ‖ challenge)` with a single-use `report` challenge. The day and tag hash enforce one use. The report names no account.
- **Group operations** — `H(L(group-operations) ‖ JCS(operations))` covers ordered `{ batchNo, added }` changes. No indices are removed or leaves zeroed.
- **Migration** — The identity signs `H(L(group-migrate) ‖ commitment ‖ groupId)`. Verification derives the commitment from the public key and binds the destination generation.
- **Author contact** — The signed document (`petitions/petition-document/v2`) includes `authorDetails.contactCommitment = H(L(author-contact) ‖ JCS({ contact, salt }))` with 32 random salt bytes in unpadded base64url. The server verifies the opening at publication and stores it outside the signed content. Both public document routes omit it.
- **Publication** — For signed document `D` excluding `contactOpening`, `versionHash = H(L(petition) ‖ JCS(D))`. The passkey signs `H(L(publish) ‖ versionHash ‖ undertakingHash ‖ H(authorCiphertext) ‖ H(authorStatement))`, where `undertakingHash = H(L(undertaking) ‖ undertakingVersion ‖ undertakingText)`.
- **Retrieval** — The author signs `H(L(export) ‖ petitionId ‖ versionHash ‖ exportNo ‖ kind ‖ nonce)`. Slot and export numbers in labelled hashes use decimal strings.

### Statements

`HPKE.Seal(petitionPub, info = 0x01 0x01 L(seal-statement), aad = versionHash, pad256(JCS({ v: 1, versionHash, fields: { _version: 1, _kind, _signer, _data } })))`

`info` is the two suite bytes followed directly by the label.

| `_kind`      | `_signer` | `_data`                                  | `proof`                              |
| ------------ | --------- | ---------------------------------------- | ------------------------------------ |
| `signature`  | `member`  | `{ ciphertextHash, ticketToken, proof }` | `BoundProof`                         |
| `signature`  | `author`  | `{ ciphertextHash, proof }`              | `{ kind: "publication", nullifier }` |
| `signature`  | `guest`   | `{ ciphertextHash, proof }`              | `{ kind: "none" }`                   |
| `withdrawal` | `member`  | `{ challenge, proof }`                   | `BoundProof`                         |
| `withdrawal` | `guest`   | `{ proof }`                              | `{ kind: "secret", secret }`         |

`BoundProof` is `{ kind: "semaphore", merkleTreeRoot, merkleTreeDepth, nullifier, points }`. Roots, nullifiers and the eight point values are canonical decimal strings of up to 78 digits. Depth is an integer from 1 to 32. Hashes use 64 lowercase hex characters. `challenge` and `ticketToken` encode 32 bytes each and `secret` 16 bytes, all in base64url.

The reader sets aside `_version` other than 1 (`other-version`), drops unrecognised data fields and requires exact proof keys and valid values. Submissions hold signatures and notices hold withdrawals. A signer that conflicts with the sealed record or independent evidence fails validation. Publication evidence binds the author row and its nullifier. A guest withdrawal applies only when its secret hashes to the record's tag.

The author's browser reconstructs `scope` as `signingScope(petitionId) = H(L(scope-sign) ‖ petitionId)` and `message` as `signingMessage(versionHash, H(ciphertext), ticketToken)` or `withdrawalMessage(petitionId, versionHash, challenge)`. It verifies every member withdrawal it applies and each signature whose handle (`member:` plus the nullifier) matches a verified withdrawal. A failed signature proof sets the row aside (`malformed`). Other member nullifiers go unchecked.

### Administrator actions

The passkey signs the whole request under the action's label. Each nonce is a single-use challenge for the corresponding purpose.

- `moderation-batch` — `H(L(moderation-batch) ‖ action ‖ JCS({ items, category, policyVersion, noteHash }) ‖ nonce)` covers one or more petitions.
- `limits` — `H(L(limits) ‖ JCS({ values, expectedRevision }) ‖ nonce)`
- `renewal` — `H(L(renewal) ‖ JCS({ family, overlapDays, closeAtSize }) ‖ nonce)`
- Module challenges use `module:<id>`, optionally with the session's account.

## 2. Blind signatures and keys

RSABSSA-SHA384-PSS-Randomized uses 3,072-bit RSA, exponent 65537, SHA-384, MGF1-SHA384, 48 bytes of PSS salt and a fresh 32-byte message prefix. See [RFC 9474 §§5, 6.2 and 7.2](https://www.rfc-editor.org/rfc/rfc9474.html#section-7.2) for the variant, key separation and encoding requirements.

Each epoch generates independent `ticket`, `admission`, `guest` and `guest-withdrawal` keys. A `<purpose>-key` entry announces each. `GET /api/tickets/keys` serves `keys: { <purpose>: <base64url SPKI> }`, the shared issuance and redemption windows and `destroyed`. After redemption closes, the server destroys the private keys, marks the epoch destroyed and purges spent rows.

The `ticket-key` announcement records `ticketKeyBits` from the generated keys. Browsers reject missing, duplicate or unsupported size announcements (`TICKET_KEY_BITS` allows 3072) and keys whose hash or modulus size disagrees. Blinded values, blind signatures and email-link signatures each have the modulus length. Node's native RSA operation checks its CRT result through OpenSSL. Finalisation checks the signature over the 32-byte random prefix followed by the token.

## 3. Public clock, group replay and renewal

### Logs

Each transparency entry chains canonical `{ kind, petitionId, day, data }`. See [TransparencyPayloads](../packages/core/src/transparency.ts). For `change`, `data.form` is `transition` (`change`, `content`, `state`) or `hashed` (`change`, `contentHash`). For `retrieval`, `data.kind` is `full` or `supplementary`. Only the latter carries `comparisonCount`.

Logs and operations use fixed `?page=k` URLs without `after`. Full log pages are immutable. Incomplete pages refresh at a boundary. Publications enter the transparency log at once. Within each slot, the other timestamp-free transparency and submissions entries sort by hash, with the author's publication row first in its submissions log. Every accepted submission has an entry. Equal hashes sort by day. Group changes retain leaf order. Public group reads expose closed slots and accept `?since=c` only at multiples of 96 changes, one file per checkpoint and slot.

For each group and changed slot, one `group-roots` entry authenticates `{ groupId, slot, slotMinutes, firstBatch, lastBatch, previousRoot, operationsHash, finalRoot, size }`. Empty slots add none. Ranges start at the empty tree and continue the previous root and batch number. The monitor replays operations and checks the slot, range, root and hash.

### Floor and renewal boundaries

On every load the browser authenticates the served leaf prefix against the logged `finalRoot`. It rebuilds the tree unless the verified root and leaf digest match its cache. A served operation root alone is insufficient. A private suffix must extend that prefix and produce the remembered root. The browser checks a partial public advance leaf by leaf before trimming the suffix. Once public, the authenticated prefix at the remembered size must reproduce that root. Any mismatch or second root for a remembered batch stops signing. The sealed witness expires after 72 hours without extension on exact retries and clears once public.

Only logged members at the proof's root count towards the floor. The browser reads the floor from the verified `ticket-key` announcement for the epoch active on its own clock, never from page data. A missing, invalid or conflicting announcement stops proof generation. The server enforces the higher of the epoch's and the current floor. A member not yet logged can submit immediately to a group whose logged members already meet the floor.

The browser selects one logged issuing epoch and checks the served window and each key against its announcement. On a key-change response to an email request it retries once with the nearer adjacent epoch, to allow for clock skew.

A commitment appears once per group. Readmission adds no duplicate. Renewal logs `group-renewal` and opens a generation that becomes visible at slot closure. Both generations accept proofs during overlap (365 days by default). The old one logs `group-closed` at the deadline or its target size, once its changes are logged and the new one meets the floor. Its roots then fail. Migration is idempotent. Devices that miss the overlap rejoin by email.

### Days and expiry

Site days use the configured time zone (default from the region) for publication, closing, receipt and daily budgets. A day starts at its first midnight. A zone change can shorten or lengthen that day. Slot and epoch IDs, expiries, sessions and per-address rate-limit days use UTC time.

Slot-aligned TTLs use `floor(now / slot) * slot + (ceil(ttl / slot) + 1) * slot`. Equal TTLs in one slot share an expiry at least the requested lifetime away. Mail delivery rounds up to a slot boundary after the sampled delay. Mail expiry rounds down at the pending or applicable epoch deadline, whichever comes first.

## 4. Anonymous endpoints and failure handling

These requests omit credentials. Uniform answers conceal signing and mailbox state. Malformed requests, invalid cryptography and public capacity limits can produce errors.

- `POST /api/tickets/email` checks site and domain capacity (`busy` when full). A spent mailbox quota gives the same padded success as acceptance without sending mail. Reservation, quota updates, retry cache and queue writes are atomic. Exact retries within the cache repeat the answer without another reservation. Only the generic delayed email fragment carries the blind signatures.
- `POST /api/admissions` checks the admission signature, spent token and commitment. It durably reserves the root and returns the private suffix through that commitment. Exact retries are idempotent. A changed commitment or invalid signature fails.
- `POST /api/tickets/allowance` checks epoch, slot, fixed batch size, membership proof and floor. A different spent batch fails before signing. Exact retries deterministically reproduce signatures. Spending is atomic.
- `POST /api/withdrawals/email` uses the mailbox quota, withdrawal budgets and padded answer. The delayed link names the device's pending withdrawal and can include admission credentials for rejoining. It names no petition.
- `POST /api/migrations` takes a signed commitment and target generation and requires membership in an older open group. Already-moved identities use no extra place. A full day returns `busy` for retry at a later unlock.
- `GET /api/groups/:groupId` and `GET /api/groups/:groupId/operations?page=k` expose the public group and its operations. No endpoint removes members.

After a lost response the browser retries the identical sealed body. A slot spent by another batch falls back to email.

## 5. Administrator requests

Tickets per device, device slots, the anonymity floor and slot length apply to the first epoch created after a change, within two epochs. Other limits apply at once.

`signedAdminAction` returns a recorded answer for an exact retry with the same nonce and `H(JCS(request))` excluding the nonce before checking the assertion again. Otherwise it verifies the active administrator's assertion before consuming the challenge in the write transaction. Refusal leaves it unused. A batch consumes its single challenge before the first petition and decides each in a separate transaction. Renewals and module reviews without retry records reject replay as spent.

## 6. Guest signatures

A signed document with `guestSignatures: true` accepts email-only signatures. The device makes the same membership proof with a throwaway identity alone in its group. Its nullifier is discarded.

Guest and guest withdrawal tickets have the member ticket's form, under their own epoch keys (§2).

### Record and tag

Each record contains only `{ v: 1, versionHash, fields }`. Author field IDs start with a letter. Reserved fields are hidden from the form.

- `_signer` is `member`, `guest` or `author`.
- Only a guest record on a guest-enabled petition carries `_guestWithdrawalTag = H(L(guest-withdraw) ‖ petitionId ‖ w)` for a random 16-byte secret `w`.

The author's browser checks field shapes, publication hashes identifying the author row, the signer's sealed `_signer` and the statement's signer (§1). A missing or unknown signer, disagreement or misplaced or missing tag sets the row aside. A guest handle is `guest:` plus the tag.

### Requests

- After checking for a cached retry, `POST /api/tickets/guest-email` checks the guest switch, epoch, `guestTicketsPerDay`, `signingEmailsPerDay` and signing domain share before signing with the guest key. The transaction rechecks the switch and domain and applies the shared mailbox quota and `guestTicketsPerAddressPerWeek`. The link is `/confirmar#g.<pendingId>.<epochId>.<signature>.<k_m>.<capsule>`. `k_m = MAC(server secret, exact normalised delivery address)` seals local receipts. `capsule` is a sealed single-use proof of the mailbox quota bucket.
- `POST /api/submissions/guest` takes the `/api/submissions` body. It recognises exact accepted retries first, then checks the petition, guest ticket and proof message, scope and fixed depth over any root. Storage matches member submissions. Only the spent ticket enforces uniqueness.
- `POST /api/withdrawals/guest-email` issues a guest withdrawal ticket under mailbox, domain and site withdrawal limits regardless of the guest switch. `POST /api/withdrawals/guest` takes `{ petitionId, ticket: { epochId, salt, randomizer, signature }, secret }` and seals at most one notice per ticket per site day across petitions to the author. The browser matches the secret to the record's tag.
- `POST /api/admissions/upgrade` uses the capsule for an account created after signing, charging an admission without a second email. A capsule admits once. Exact retries return the same signature.

`budgets` holds daily counts and `admission_upgrades` tracks used capsules until both capsule and epoch have ended. These tables store no address, `k_m`, `w` or tag in cleartext.

## 7. Post-quantum protection

| Part                                | Protection                                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sealed records and statements       | X-Wing combines X25519 and ML-KEM-768. Either half suffices for confidentiality. Sealing authenticates the version and suite descriptor on new keys and records.                                              |
| TLS traffic                         | The hybrid key exchange that browsers, Node and Caddy negotiate by default.                                                                                                                                   |
| Account keyring writes and recovery | ES384 (P-384) and ML-DSA-44, both required and bound to both public keys, with a suite descriptor.                                                                                                            |
| Passkeys and publication            | Registration requests ML-DSA first, then ES384, EdDSA, ES256 and RS256. Unrequested algorithms fail. Server, browsers, monitor and archive checker verify ML-DSA. Requests and storage accommodate ML-DSA-87. |
| Blind tickets                       | RSA 3072 from each epoch. No quantum resistance. Redemption ends with the epoch's grace period.                                                                                                               |
| Membership proofs                   | Semaphore's audited circuit and ceremony, Groth16 on BN254. No quantum resistance. BN254 gives about 100 bits against classical attacks.                                                                      |
| Public logs, hashes and archives    | SHA-256 chains and opaque stored bytes.                                                                                                                                                                       |

## 8. Shared list link

The author's browser generates a random 16-byte secret `s` carried in the link fragment. With empty salts, `fileId = HKDF-SHA256(s, L(shared-list-name), 16)` gives 22 base64url characters and `k = HKDF-SHA256(s, L(shared-list-key), 32)` gives the file key.

The first 19 PDF bytes stay clear (UTF-8 `%PDF-1.4\n%âãÏÓ\n`). AES-256-GCM seals the remainder in 1 MiB chunks with 16-byte tags. Each nonce is the zero-based chunk number in 11 big-endian bytes followed by 1 for the last chunk or 0 otherwise. Additional data is `L(shared-list-chunk)` followed directly by the 19 opening bytes without length prefixes. An altered opening, missing end or dropped, moved or added chunk fails authentication. Locked size is `pdf + 16 × max(1, ⌈(pdf − 19) / 2^20⌉)` bytes, at most 100,000,000.

The browser uploads ordered 8 MiB parts (last possibly shorter) for the petition's latest logged opening, made today or yesterday. Each PUT names the file ID and part length. The server checks session, petition, upload, part number and size allowance before reading, then checks the opening on the first part. It acknowledges a same-length retry of the latest stored part. A part past the size allowance ends the upload. Completion checks the total size and permits replay. Restarting uses a new secret and file ID.

The server stores the locked file and the author's copy of `s` sealed with AES-256-GCM under the account key, binding account, petition and file IDs as additional data. One recipient action counts one download and returns a token containing the issue minute, random bytes and a MAC binding both to the file ID. Each part request sends `X-List-Token`. Tokens last six hours with one minute of issuance tolerance. Each replica allows 48 part requests per token per UTC day.
