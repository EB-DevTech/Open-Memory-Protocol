# omp — Open Memory Protocol CLI

Convert AI platform exports into portable OMP archives (`.omp.zip`) and validate them against the OMP v2.0 schemas.

> Status: 0.1.0, not yet published to npm. Run it from this repository.

## Install (from source)

```bash
git clone https://github.com/EB-DevTech/Open-Memory-Protocol.git
cd Open-Memory-Protocol/cli
npm install
npm link   # makes the `omp` command available
```

Requires Node.js 20 or later.

## Back up your ChatGPT history

1. In ChatGPT, open **Settings → Data controls → Export data**. You get an email with a `.zip`.
2. Convert it. Either the zip or the `conversations.json` inside it works:

```bash
omp convert chatgpt ./chatgpt-export.zip -o ./my-backup.omp.zip
# ✓ Wrote ./my-backup.omp.zip: 847 conversations, 12,453 messages
```

3. Validate it:

```bash
omp validate ./my-backup.omp.zip
# ✓ Valid OMP Archive: 847 conversations, 12,453 messages
```

Everything runs locally. Nothing is uploaded.

## Encrypt an archive

Archives can be encrypted with a password, with a post-quantum public key, or both. Content is encrypted with AES-256-GCM. The format is defined in [spec/encrypted-archive.md](../spec/encrypted-archive.md).

```bash
# With a password (Argon2id key derivation). You are asked for it twice.
omp encrypt ./my-backup.omp.zip
omp decrypt ./my-backup.omp.zip.enc

# With a post-quantum key pair (ML-KEM-768 + X25519)
omp keygen -o mykey                         # writes mykey.pub and mykey.key
omp encrypt ./my-backup.omp.zip -r mykey.pub
omp decrypt ./my-backup.omp.zip.enc -i mykey.key
```

- Share `mykey.pub` with anyone who should be able to send you an encrypted archive. Keep `mykey.key` secret and backed up: without it, an archive encrypted only to that key cannot be recovered.
- Pass `-r` several times to encrypt for several people, and add `-p` to also allow a password.
- For scripts, set the `OMP_PASSWORD` environment variable instead of typing the password.
- `mykey.key` is stored unencrypted on disk with owner-only permissions.

## What the ChatGPT connector does

- Follows the branch you last saw in each conversation. Regenerated or edited-away answers are not included.
- Keeps your custom instructions as a `system` message, and skips ChatGPT's hidden scaffolding messages.
- Maps text, images, code, and code-interpreter output to OMP content blocks (`text`, `image`, `code`, `tool_result`).
- Records uploaded files as attachments with a `chatgpt-file://` reference. File bytes are not copied into the archive yet.
- Keeps ChatGPT ids and anything it does not recognize under `extensions`, so nothing is silently dropped.
- Keeps ChatGPT ids that are already UUIDs, and derives a stable UUID for the rest, so converting the same export twice gives the same ids.

## Archive checksum

`manifest.json` carries `checksum: "sha256:<hex>"`. The spec requires a SHA-256 checksum (§8.4) but does not yet say what it covers. This CLI computes it as SHA-256 over the lines `<path>\n<sha256 of entry>\n` for every entry except `manifest.json`, sorted by path. This is a proposed definition for the spec.

## Development

```bash
npm test                    # unit tests
npm run validate-examples   # check spec/examples against spec/schemas
```
