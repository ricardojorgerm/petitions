# Threat model

## Adversaries

- **A. Database leak.** A copy of the database and backups, without server secrets, logs or live traffic.
- **B. Curious operator.** Runs the published code and reference deployment unchanged. Has database access, server secrets, configured application and infrastructure logs and email-provider records. Can analyse retained data offline, including timing, without adding collection.
- **C. Malicious operator.** Can modify the server and served JavaScript, log all network metadata, retain nullifiers during verification, publish fake keys or groups, register fake accounts, drop or delay requests and collude with hosting, CDN and email providers. Cannot break the cryptography, authenticators or user devices.

## What is protected

✓ protected · ◐ partially or conditionally · ✗ not protected

| Property                                          | A. Database leak                                                                              | B. Curious operator                                                                                                                               | C. Malicious operator                                                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Signer record contents                            | ✓ HPKE (X-Wing) to the author's key                                                           | ✓                                                                                                                                                 | ◐ genuine client code only                                                                                          |
| Who signed which petition                         | ◐ no account, clear nullifier or IP columns on submissions. Storage metadata aids correlation | ◐ no explicit account link. Metadata and backups can narrow timing below a slot. Delayed mail does not hide the first click-to-signature sequence | ✗ IP and timing correlation. ◐ with a different network                                                             |
| “Has this identity already signed?” oracle        | ✓ no clear signing nullifiers or duplicate flags                                              | ✓ new and repeat submissions receive identical responses and count alike. Nullifiers stay sealed to the author                                    | ◐ retained verification nullifiers reveal repetition by an unknown identity, without naming it. Users get no oracle |
| Saved details and receipts                        | ✓                                                                                             | ✓                                                                                                                                                 | ◐ genuine code only                                                                                                 |
| Email addresses                                   | ◐ keyed quota HMACs for 7 days. Queue sealed under the server secret                          | ✗ visible at send and in provider records                                                                                                         | ✗                                                                                                                   |
| Real identity behind an account                   | ✓ no identity required. Published author fields are public                                    | ✓ no identity required or IPs retained by the reference deployment                                                                                | ✗                                                                                                                   |
| Petition text, recipient and key                  | n/a                                                                                           | ✓                                                                                                                                                 | ◐ version-pinned signing links and independent monitoring detect changes. An unpinned visit trusts the site         |
| Signature count accuracy                          | n/a                                                                                           | ◐ received submissions include repeats and multiple accounts per person                                                                           | ✗ submissions can be fabricated. Receipts and public submissions logs detect drops                                  |
| Applying a withdrawal requires the signer's proof | ✓                                                                                             | ✓                                                                                                                                                 | ✓ the author's browser verifies proof of the identity secret or a matching guest secret                             |
| Retrieval log                                     | n/a                                                                                           | ✓                                                                                                                                                 | ◐ cannot be forged. Omissions detectable via the transparency log                                                   |

Column B assumes the [supplied deployment](../apps/server/deploy/README.md). The [architecture](architecture.md) describes how the parts work and the [protocol](protocol.md) defines the messages.

## Storage

- **Unpublished signatures** — Journals and copies hold sealed records, ticket hashes, petitions and slots until publication. After cleanup, freed blocks, filesystem journals, volume snapshots and backups can still hold them. Neither Valkey nor the filesystem guarantees erasure.
- **Journal activity** — Padding hides arrivals that fit the minimum block. File sizes and dates reveal busier periods.
- **Node link** — Calls are authenticated and not encrypted. An observer sees the petition and timing of pending operations, without signer addresses.
- **PostgreSQL order** — Rows store days and random IDs. Transaction IDs, physical layout, WAL and logical exports can still reveal finer ordering, without reliable timestamps. Group leaf positions preserve admission order.
- **Statement sizes** — Stored lengths reveal how many guests and members signed a petition each day, without identifying anyone.
- **Author contact** — Public responses omit the contact. The stored document, dumps and archives include it. The contact action can disclose it.
- **Modules** — A leak includes module tables and whatever they hold about authors.
- **Deleted accounts** — An undated keyed MAC of the account ID remains.

## Devices

- Browser-held keys and the 15-minute tab cache do not protect against someone who copies the browser profile. Passkeys without PRF leave the account key on the device.
- Cleanup cannot change earlier device images or backups.
- Guest receipts open with a key in the email link, which the operator and mail provider can see. The receipts exist only in that browser. Other users of the browser can see how many there are and when they expire.

## Timing

- C sees addresses and live requests. It can link an admission to the signature that follows it, a guest's email to the click, and a group migration to account activity in the same visit.
- Slots and hash order hide arrival order in public data, except the order of group additions.
- The longer email delay separates the request from the signature. It does not hide the click.
- Collecting the weekly allowance is observable. The server keeps a weekly tag for it until the epoch ends, unrelated to any petition.
- Each replica counts requests under a keyed hash of the address, in memory only, with a new key each day.

## People and counts

- Accounts require no real identity. One person can have several accounts or mailboxes, and members can pass tickets to each other. The anonymity floor counts members, not independent people.
- The browser refuses a repeat it knows about. A modified client, or a second device before the two synchronise, can sign again. Every accepted signature counts and reaches the author unmarked. Checking on the server would reveal who had signed.
- No software compares signer details. The author can compare them by hand. A matching document number shows only that the same number was entered.
- The signer's browser enforces address restrictions. Neither the server nor the author's review checks them.
- A ticket proves nothing about a record's contents. The author's browser sets unreadable or inconsistent rows aside with a reason.
- Deleted accounts count towards the floor until the group is renewed.
- Anyone who knows an address can use up its weekly email quota, or a small domain's daily one.
- Rate limits cannot separate people who share an address or combine activity spread over many. Proof of work slows harvesting without preventing it.

## No low-entropy hashing

The server stores no plain hashes of document numbers, names, email addresses, birth dates or electoral numbers. Email quotas use keyed hashes kept for seven days. Reference codes hash the sealed record, which is random.

## Withdrawals

- Only proof of the signer's secret makes a withdrawal match a signature. The answer never says whether one matched.
- The browser verifies a signature's proof only when a verified withdrawal names it. A forged nullifier in a statement can stop a later withdrawal from matching.
- Losing unsynchronised history loses receipts, not signatures.

## Authors

Public documents identify the author's account and passkey, so petitions by one account can be linked. The author's signing identity is separate from the publication identity. No answer links the account to an anonymous signature.

## Trusting the site's code

- Scripts, styles, Web Workers and proving files run only if they match the hashes in the page. C controls the page and can replace the whole client.
- Browsers have no such check for the two service workers (`editor-offline`, `download-worker`). The monitor compares them with the manifest.
- The signing page does not compare the title, author or fields it displays with the signed document it seals against.
- An unpinned visit trusts the site for the petition's text and key. Links that carry the version, and the [monitor](../tools/monitor/), detect a change.
- The monitor compares the served files with a release only when given that release's hashes (`--expected`). The logs have no independent witness.

## Broken cryptography

Records stay closed while either X25519 or ML-KEM-768 holds. Blind tickets and membership proofs have no post-quantum protection: a break would allow forged tickets until the epoch closes and forged membership proofs, without opening records. See the [algorithms](protocol.md#7-post-quantum-protection).

## Delivered lists

- Anyone with a shared link can read the list until it expires or its downloads run out. Without the link the site sees the file's size and download count.
- Unselected fields appear nowhere in the PDF, including its metadata. Recipients can keep and copy it.
- The page footer, export reference and dot pattern do not prove that a list is genuine or show who disclosed a copy. The site certifies neither.
