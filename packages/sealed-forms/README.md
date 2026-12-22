# @petitions/sealed-forms

This private TypeScript package seals answers in the respondent's browser to the creator's key. It takes bytes, plain objects and caller-supplied protocol labels. It uses no network, storage, DOM or other workspace packages.

## Publish and seal

1. Generate an X-Wing pair with `generateKeyPair()`. Define the document schema and compute `documentHash(label, document)` for each version. Hashes and JSON payloads use JCS (RFC 8785). Non-plain objects and lone UTF-16 surrogates are invalid.
2. Provide kinds, validators and normalisers through `FieldLookup`. Before publication, call `fieldConfigurationIsSupported` to check types and references, including validator applicability.
3. Authenticate the creator's key independently, for example through a verified document signature (`./signed`). `isPublicKey(bytes)` checks encoding only. Anyone with the public key can seal.
4. Call `sealRecord(publicKey, { v: 1, versionHash, fields }, infoLabel)`. `versionHash` is the document hash in hex (`toHex` from `./primitives`). Only those three members are sealed. The version hash is also authenticated additional data. Use `sealJson` for unpadded JSON bound to a version. `sealJson`, `openRecord` and `openJson` take the hash as bytes.
5. Check incoming records with `isSealedRecord(bytes, maxBytes)` for suite lengths and size. `sealedRecordLength(envelopeBytes)` gives the current encoded size, including at least one 256-byte padding block.

Records use HPKE (RFC 9180), X-Wing (X25519 and ML-KEM-768), HKDF-SHA256 and ChaCha20-Poly1305. Plaintext is padded to a multiple of 256 bytes. The format and suite bytes form a descriptor bound into HPKE `info`. Bare 32-byte keys and compatible descriptorless records in the frozen archives use DHKEM(X25519) for opening only.

## Open and validate

Only the key holder imports `./open`. Check stored keys with `keysMatch(privateKey, publicKey)`. `openRecord(privateKey, ciphertext, infoLabel, versionHash)` authenticates and checks the envelope. Authentication failures propagate. Authenticated malformed records raise `RecordError` with `padding`, `envelope` or `version`.

Treat every answer as untrusted. Before reading fields, call `checkRecordFieldShapes` for field IDs and value shapes, then `validateRecord` for form checks. Validate `openJson` results (`unknown`) and `openBytes` output (raw plaintext) separately.

## Entries

- `.` exports hashing, sealing, envelope and error types, size checks, field kinds and validation.
- `./open` exports key generation, matching and opening.
- `./primitives` exports byte, hex and base64url conversions, JCS, SHA-256, labelled hashes, HMAC, `sealBytes`, `Secret` and `wipe`.
- `./signed` exports `creatorChallenge` and `verifyCreator` for a caller-supplied verifier.
- `./unique` exports `createMembershipProof` and `verifyMembershipProof` for Semaphore v4 and loads snarkjs.
- `./unique/identity` provides identities, commitments, groups, roots, `computeNullifier`, `Nullifier`, wire shape and bindings without proving.
- `./unique/binding` supplies scopes and messages without Semaphore packages.
- `./unique/artifacts` locates proving files for Node builds and tests.

[Surface tests](test/surface.test.ts) check that the root, identity and binding entries bundle none of the optional libraries. [Dependency rules](../../tools/dependency-cruiser.cjs) isolate optional entries and restrict opening to the browser client through its crypto wrapper.
