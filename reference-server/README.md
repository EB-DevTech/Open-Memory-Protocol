# OMP reference Memory Host

A self-hostable Memory Host for the Open Memory Protocol. It implements the Section 7 API over storage that is encrypted at rest, and speaks TLS 1.3 with post-quantum hybrid key agreement.

> Status: 0.1.0. A reference implementation for one user's vault. It has not had an independent security review. Do not put sensitive data in it yet.

## Run it

Requires Node.js 22.13 or later. From the repository root:

```bash
(cd cli && npm ci)                 # shared archive and crypto code
cd reference-server
node bin/omp-server.js --data ./omp-data
```

On first start it prints an API key once. Store it; only its hash is kept.

```bash
export KEY=omp_...
# Import a backup made with the omp CLI
curl -X POST -H "Authorization: Bearer $KEY" --data-binary @my-backup.omp.zip http://127.0.0.1:3000/restore
# Search it
curl -H "Authorization: Bearer $KEY" "http://127.0.0.1:3000/search?q=database+schema"
```

### With TLS

```bash
node bin/omp-server.js --host 0.0.0.0 --port 443 --tls-cert cert.pem --tls-key key.pem
```

The server then requires TLS 1.3 and prefers the hybrid post-quantum key agreement X25519MLKEM768 (RFC 10024), falling back to X25519 for older clients. This needs a Node.js build with OpenSSL 3.5 or later (`node -p process.versions.openssl`). Without a certificate the server only listens on 127.0.0.1 and must sit behind a TLS terminator that offers X25519MLKEM768.

### With the master key in a cloud key service

By default the master key is a file beside the database. In a cloud deployment, keep it in the provider's key service instead, so a copied disk or database is useless without access to that key.

```bash
# Google Cloud KMS: a symmetric ENCRYPT_DECRYPT key. Uses the VM's or pod's service account.
OMP_KEY_PROVIDER=gcp-kms \
OMP_GCP_KMS_KEY=projects/P/locations/L/keyRings/R/cryptoKeys/K \
node bin/omp-server.js --data ./omp-data

# AWS KMS: a symmetric key. Uses AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, or the EC2 instance role.
OMP_KEY_PROVIDER=aws-kms OMP_AWS_KMS_KEY_ID=alias/omp-vault AWS_REGION=us-east-1 \
node bin/omp-server.js --data ./omp-data
```

The service account or role needs only encrypt and decrypt on that one key. The key service is called once at start-up and once when the whole vault is deleted, never per request, so it adds no latency to reads and writes. If the key service is unreachable the server will not start. A vault is tied to the provider and key that created it.

Symmetric AES-256 KMS keys are quantum-resistant. These providers were tested against local stand-ins for both services, and the AWS request signing against AWS's published test vector. They have not yet been run against real Google Cloud or AWS accounts.

### With Docker

```bash
docker build -f reference-server/Dockerfile -t omp-server .    # from the repository root
docker run -p 3000:3000 -v omp-data:/data omp-server
```

The container serves plain HTTP for a TLS terminator in front of it.

## API

All endpoints except the conformance declaration need `Authorization: Bearer <api key>`.

| Method | Endpoint | Notes |
| --- | --- | --- |
| GET | `/.well-known/omp` | Conformance declaration, including the `cryptography` block. Public. |
| POST, GET | `/conversations` | Create; list with `platform`, `tag`, `after`, `before`, `cursor`, `limit`. Lists omit messages. |
| GET, PATCH, DELETE | `/conversations/{id}` | PATCH accepts `title`, `tags`, `summary`. |
| DELETE | `/conversations/{id}/messages/{message_id}` | Delete one message. |
| POST, GET | `/memories` | Create; list with `type`, `platform`, `tag`, `active`. |
| GET, PATCH, DELETE | `/memories/{id}` | PATCH accepts `content`, `tags`, `active`, `expires_at`. |
| GET | `/search?q=` | Keyword search over titles, messages, and memory records. All words must match. |
| POST | `/backup` | Returns a job. Optional body `{"recipients": [<OMP public key>, ...]}` encrypts the archive to post-quantum keys. |
| GET | `/backup/{job_id}`, `/backup/{job_id}/download` | Status, then the archive. Kept in memory for 15 minutes. |
| POST | `/restore` | Body is the `.omp.zip`. Returns a job. |
| GET | `/restore/{job_id}` | Status and the import summary. |
| POST | `/delete` | Bulk delete in two steps (below). |

Errors use the Section 7.4 envelope. List endpoints use cursor pagination with `next_cursor` and `has_more`.

### Restore never overwrites

A message whose id is already in the vault is skipped. A conversation that already exists gains only its missing messages. The summary reports what was imported, merged, and skipped.

### Bulk delete confirms its scope

```bash
# 1. Preview. Nothing is deleted.
curl -X POST -H "Authorization: Bearer $KEY" -d '{"filter":{"platform":"chatgpt"}}' http://127.0.0.1:3000/delete
# {"status":"confirmation_required","scope":{...},"message":"This will permanently delete ...","confirm":"<token>"}

# 2. Confirm with the token.
curl -X POST -H "Authorization: Bearer $KEY" -d '{"filter":{"platform":"chatgpt"},"confirm":"<token>"}' http://127.0.0.1:3000/delete
```

Filters: `platform`, `before`, `after`, or `{"all": true}` for the whole vault. The token is bound to the filter and the exact counts, so it stops working if the vault changes in between. Deleting the whole vault also replaces the data key, so leftover disk blocks cannot be decrypted.

## Security design

| Layer | What this server does |
| --- | --- |
| In transit | TLS 1.3 only, X25519MLKEM768 preferred, when given a certificate |
| At rest | Every record sealed with AES-256-GCM under a random data key. The record's kind and id are bound in as associated data. |
| Key hierarchy | The data key is wrapped by a master key held by a key provider: Google Cloud KMS, AWS KMS, or a local software key (`<data>/master.key` or `OMP_MASTER_KEY`). |
| Backups | Plain `.omp.zip`, or encrypted to X-Wing (ML-KEM-768 + X25519) public keys |
| Authentication | One API key with 256 bits of entropy; only its SHA-256 hash is stored |

What is in the clear on disk: record ids, record counts and sizes, and the API key hash. Titles, messages, tags, platforms, and dates are encrypted.

### Limits of this version

- **The master key sits next to the data by default.** That protects a copied database file only if the key file is not copied with it. For real protection use a cloud key service (above) or supply `OMP_MASTER_KEY` from a secret store. HSM providers and release of the key only to an attested confidential VM are not built yet.
- **Search and listing use an in-memory index** of decrypted metadata and message text, built at startup. Memory use grows with vault size. This is the part a confidential VM protects.
- **One vault, one API key.** No multi-tenancy, OAuth, roles, or audit log (Level 3 features).
- **Backups and restores run in process** and hold the archive in memory. The default upload limit is 256 MB.
- **No rate limiting, attachments, semantic search, or scheduled backups.** The declaration therefore reports Level 1, Portable.
- **No archive signatures yet.**
- Uses `node:sqlite`, which Node.js still marks experimental.

## Development

```bash
npm test    # API, encryption-at-rest, key service, and TLS tests
```
