# OMP Encrypted Archive Container, Version 1 (Draft)

**Status:** Draft extension to OMP v2.0, Section 8.2. Not yet approved through the OEP process.

This document defines how an OMP Archive (`.omp.zip`) is encrypted for storage or transfer. It specifies the algorithms required by Section 8.2 as a concrete byte format, so that any implementation can open an archive encrypted by any other.

The key words "MUST", "MUST NOT", "SHOULD", and "MAY" are interpreted as described in RFC 2119.

## 1. Goals

* **Quantum-resistant confidentiality.** An archive recorded today stays confidential against an attacker with a future quantum computer.
* **Tamper evidence.** Any change, truncation, or reordering is detected before plaintext is released.
* **Several ways in.** One archive can be opened by a password, by one or more public-key recipients, or both.
* **Fast and streamable.** Bulk data uses hardware-accelerated AES-256-GCM in fixed-size chunks.

## 2. File layout

An encrypted archive is a single file. The RECOMMENDED extension is `.omp.zip.enc`.

| Part | Size | Contents |
| :---- | :---- | :---- |
| Magic | 10 bytes | ASCII `OMP-ENC-1` followed by a line feed (0x0A) |
| Header length | 4 bytes | Unsigned 32-bit big-endian length of the header in bytes |
| Header | variable | UTF-8 JSON object (Section 3) |
| Chunks | variable | One or more encrypted chunks (Section 5) |

Implementations MUST reject a header longer than 1 MiB.

## 3. Header

```json
{
  "omp_encryption": "1",
  "cipher": "AES-256-GCM",
  "chunk_size": 65536,
  "nonce_prefix": "<base64, 7 bytes>",
  "recipients": [ ... ]
}
```

| Field | Required | Description |
| :---- | :---- | :---- |
| omp_encryption | MUST | Container version. This document defines `"1"`. |
| cipher | MUST | Content cipher. Version 1 defines only `"AES-256-GCM"`. |
| chunk_size | MUST | Plaintext bytes per chunk. MUST be between 4,096 and 4,194,304. 65,536 is RECOMMENDED. |
| nonce_prefix | MUST | 7 random bytes, base64. |
| recipients | MUST | One or more recipient stanzas (Section 4). |

All binary values are standard base64 with padding. Implementations MUST reject an unknown `omp_encryption` or `cipher` value and MUST ignore unknown header fields.

## 4. Recipients

The archive is encrypted under a random 256-bit **file key**. Each recipient stanza holds one copy of the file key, wrapped with AES-256-GCM under a key-encryption key (KEK). The wrap uses a random 12-byte nonce and the ASCII string `OMP-ENC-1 key wrap` as associated data. `wrapped_key` is the 32-byte ciphertext followed by the 16-byte tag.

### 4.1 Password

```json
{ "type": "password", "kdf": "argon2id", "m": 65536, "t": 3, "p": 1,
  "salt": "<base64, 16 bytes>", "nonce": "<base64, 12 bytes>", "wrapped_key": "<base64, 48 bytes>" }
```

The KEK is Argon2id (RFC 9106) over the UTF-8 encoding of the NFKC-normalized password, with the given salt, memory `m` in KiB, passes `t`, parallelism `p`, and a 32-byte output. Writers SHOULD use at least `m` = 65536 (64 MiB) and `t` = 3. Readers MUST reject `m` above 1,048,576, `t` above 16, or `p` above 8, so that a hostile file cannot exhaust memory.

A password stanza is only as strong as the password. It is quantum-resistant when the password has high entropy.

### 4.2 X-Wing (ML-KEM-768 + X25519)

```json
{ "type": "X-Wing", "key_id": "<16 hex characters>", "kem_ct": "<base64, 1120 bytes>",
  "nonce": "<base64, 12 bytes>", "wrapped_key": "<base64, 48 bytes>" }
```

The writer encapsulates to the recipient's X-Wing public key (draft-connolly-cfrg-xwing-kem), a hybrid of ML-KEM-768 (FIPS 203) and X25519. This yields a KEM ciphertext `kem_ct` and a 32-byte shared secret. The KEK is HKDF-SHA-256 with the shared secret as input keying material, `kem_ct` as salt, the ASCII string `OMP-ENC-1 X-Wing key wrap` as info, and a 32-byte output.

`key_id` is the first 16 hexadecimal characters of the SHA-256 hash of the public key. It lets a reader pick the right stanza and is not secret.

The archive stays confidential unless both ML-KEM-768 and X25519 are broken.

### 4.3 Key files

Keys are exchanged as JSON:

```json
{ "omp_key": "1", "type": "public", "alg": "X-Wing", "key_id": "...", "key": "<base64, 1216 bytes>" }
{ "omp_key": "1", "type": "secret", "alg": "X-Wing", "key_id": "...", "key": "<base64, 32 bytes>", "public_key": "..." }
```

A secret key file MUST be stored with access limited to its owner. Losing it makes every archive encrypted only to that key permanently unreadable.

## 5. Chunks

The plaintext is split into chunks of `chunk_size` bytes; the last chunk may be shorter. An empty plaintext is encoded as one empty chunk. Each chunk is encrypted with AES-256-GCM under the file key and stored as ciphertext followed by its 16-byte tag.

* **Nonce (12 bytes):** `nonce_prefix` (7 bytes), then the chunk index as an unsigned 32-bit big-endian integer starting at 0, then one byte that is `0x01` for the last chunk and `0x00` otherwise.
* **Associated data:** the SHA-256 hash of the magic, header length, and header bytes exactly as stored.

Binding the header into every chunk means a modified header fails authentication. The last-chunk byte means a truncated file, or one with data appended, fails authentication.

Readers MUST verify each chunk before using its plaintext and MUST reject the whole archive if any chunk fails. A file key MUST NOT be reused for another archive.

## 6. Relationship to the manifest checksum

Encryption wraps the finished `.omp.zip`, including its `manifest.json` checksum (Section 8.4). After decryption, readers MUST still validate the archive as usual.

## 7. Open items

* X-Wing is an IETF draft, not yet an RFC. If its final form changes, a new stanza type will be added; `"X-Wing"` stanzas written by version 1 remain readable.
* Signatures (ML-DSA, Section 8.4) are not part of this container yet.
* A stanza type for hardware or cloud key services (HSM, KMS) is planned for Memory Host deployments.
