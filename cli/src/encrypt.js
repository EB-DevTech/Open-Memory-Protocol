import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
import { argon2id } from '@noble/hashes/argon2.js';

/**
 * OMP encrypted archive container, version 1. See spec/encrypted-archive.md.
 *
 *   magic (10 bytes) | header length (uint32 BE) | header (JSON) | chunks
 *
 * Content is AES-256-GCM in fixed-size chunks under a random file key. The file
 * key is wrapped once per recipient: by a password (Argon2id) or by a hybrid
 * post-quantum public key (X-Wing: ML-KEM-768 + X25519).
 */
export const MAGIC = Buffer.from('OMP-ENC-1\n', 'ascii');
export const KEY_ALG = 'X-Wing';
const CIPHER = 'AES-256-GCM';
const CHUNK_SIZE = 64 * 1024;
const TAG = 16;
const WRAP_AAD = Buffer.from('OMP-ENC-1 key wrap', 'ascii');
const KEM_INFO = Buffer.from('OMP-ENC-1 X-Wing key wrap', 'ascii');
// RFC 9106 second recommended option: 64 MiB, 3 passes.
export const DEFAULT_ARGON2 = { m: 64 * 1024, t: 3, p: 1 };
const LIMITS = { header: 1024 * 1024, m: 1024 * 1024, t: 16, p: 8, minChunk: 4096, maxChunk: 4 * 1024 * 1024 };

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const unb64 = (value, name) => {
  if (typeof value !== 'string') throw new Error(`Encrypted archive header is missing ${name}`);
  return Buffer.from(value, 'base64');
};

export function isEncrypted(bytes) {
  return bytes.length >= MAGIC.length && Buffer.from(bytes.subarray(0, MAGIC.length)).equals(MAGIC);
}

export function keyId(publicKey) {
  return createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
}

/** Generate a hybrid post-quantum key pair for receiving encrypted archives. */
export function generateKeyPair() {
  const { publicKey, secretKey } = xwing.keygen();
  const id = keyId(publicKey);
  return {
    publicKey: { omp_key: '1', type: 'public', alg: KEY_ALG, key_id: id, key: b64(publicKey) },
    secretKey: { omp_key: '1', type: 'secret', alg: KEY_ALG, key_id: id, key: b64(secretKey), public_key: b64(publicKey) },
  };
}

function loadKey(obj, type) {
  if (!obj || obj.omp_key !== '1' || obj.type !== type) throw new Error(`Not an OMP ${type} key file`);
  if (obj.alg !== KEY_ALG) throw new Error(`Unsupported key algorithm "${obj.alg}"`);
  return obj;
}

function gcmSeal(key, nonce, plaintext, aad) {
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(aad);
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}

function gcmOpen(key, nonce, sealed, aad) {
  if (sealed.length < TAG) throw new Error('truncated');
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(aad);
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
}

function passwordKek(password, salt, { m, t, p }) {
  return Buffer.from(argon2id(Buffer.from(password.normalize('NFKC'), 'utf8'), salt, { m, t, p, dkLen: 32 }));
}

const kemKek = (sharedSecret, kemCt) => Buffer.from(hkdfSync('sha256', sharedSecret, kemCt, KEM_INFO, 32));

function chunkNonce(prefix, counter, last) {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(counter, 7);
  n[11] = last ? 1 : 0;
  return n;
}

/**
 * Encrypt bytes for one or more recipients.
 * @param {Uint8Array} plaintext
 * @param {{ password?: string, recipients?: object[], argon2?: {m:number,t:number,p:number} }} options
 */
export function encryptArchive(plaintext, { password, recipients = [], argon2 = DEFAULT_ARGON2 } = {}) {
  if (!password && recipients.length === 0) throw new Error('A password or at least one recipient key is required');
  const fileKey = randomBytes(32);
  const stanzas = [];
  if (password) {
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const kek = passwordKek(password, salt, argon2);
    stanzas.push({ type: 'password', kdf: 'argon2id', ...argon2, salt: b64(salt), nonce: b64(nonce), wrapped_key: b64(gcmSeal(kek, nonce, fileKey, WRAP_AAD)) });
  }
  for (const r of recipients) {
    const pub = loadKey(r, 'public');
    const { sharedSecret, cipherText } = xwing.encapsulate(unb64(pub.key, 'key'));
    const nonce = randomBytes(12);
    const kek = kemKek(sharedSecret, cipherText);
    stanzas.push({ type: KEY_ALG, key_id: pub.key_id, kem_ct: b64(cipherText), nonce: b64(nonce), wrapped_key: b64(gcmSeal(kek, nonce, fileKey, WRAP_AAD)) });
  }

  const prefix = randomBytes(7);
  const header = Buffer.from(JSON.stringify({ omp_encryption: '1', cipher: CIPHER, chunk_size: CHUNK_SIZE, nonce_prefix: b64(prefix), recipients: stanzas }), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  const preamble = Buffer.concat([MAGIC, len, header]);
  const aad = createHash('sha256').update(preamble).digest();

  const input = Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  const parts = [preamble];
  const count = Math.max(1, Math.ceil(input.length / CHUNK_SIZE));
  for (let i = 0; i < count; i++) {
    const chunk = input.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    parts.push(gcmSeal(fileKey, chunkNonce(prefix, i, i === count - 1), chunk, aad));
  }
  return Buffer.concat(parts);
}

function parse(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!isEncrypted(buf)) throw new Error('Not an OMP encrypted archive');
  if (buf.length < MAGIC.length + 4) throw new Error('Encrypted archive is truncated');
  const headerLen = buf.readUInt32BE(MAGIC.length);
  const bodyStart = MAGIC.length + 4 + headerLen;
  if (headerLen > LIMITS.header || bodyStart > buf.length) throw new Error('Encrypted archive header is invalid or truncated');
  let header;
  try {
    header = JSON.parse(buf.subarray(MAGIC.length + 4, bodyStart).toString('utf8'));
  } catch {
    throw new Error('Encrypted archive header is not valid JSON');
  }
  if (header.omp_encryption !== '1') throw new Error(`Unsupported encrypted archive version "${header.omp_encryption}"`);
  if (header.cipher !== CIPHER) throw new Error(`Unsupported cipher "${header.cipher}"`);
  const size = header.chunk_size;
  if (!Number.isInteger(size) || size < LIMITS.minChunk || size > LIMITS.maxChunk) throw new Error('Encrypted archive has an invalid chunk size');
  if (!Array.isArray(header.recipients)) throw new Error('Encrypted archive header has no recipients');
  const prefix = unb64(header.nonce_prefix, 'nonce_prefix');
  if (prefix.length !== 7) throw new Error('Encrypted archive has an invalid nonce prefix');
  return { header, prefix, aad: createHash('sha256').update(buf.subarray(0, bodyStart)).digest(), body: buf.subarray(bodyStart) };
}

/** Recipient summary for display, without any secrets. */
export function describeEncrypted(bytes) {
  const { header } = parse(bytes);
  return header.recipients.map((s) => (s.type === 'password' ? { type: 'password' } : { type: s.type, key_id: s.key_id }));
}

function unwrapFileKey(stanzas, { password, identity }) {
  if (identity) {
    const sk = loadKey(identity, 'secret');
    for (const s of stanzas.filter((x) => x.type === KEY_ALG && (!x.key_id || x.key_id === sk.key_id))) {
      try {
        const kemCt = unb64(s.kem_ct, 'kem_ct');
        const ss = xwing.decapsulate(kemCt, unb64(sk.key, 'key'));
        return gcmOpen(kemKek(ss, kemCt), unb64(s.nonce, 'nonce'), unb64(s.wrapped_key, 'wrapped_key'), WRAP_AAD);
      } catch {
        // try the next stanza
      }
    }
    throw new Error('This key cannot decrypt the archive');
  }
  const candidates = stanzas.filter((x) => x.type === 'password');
  if (candidates.length === 0) throw new Error('This archive is not password-encrypted; a key file is required');
  if (!password) throw new Error('A password is required');
  for (const s of candidates) {
    if (s.kdf !== 'argon2id') continue;
    const { m, t, p } = s;
    if (![m, t, p].every(Number.isInteger) || m < 8 || m > LIMITS.m || t < 1 || t > LIMITS.t || p < 1 || p > LIMITS.p)
      throw new Error('Encrypted archive has unsupported Argon2id parameters');
    try {
      return gcmOpen(passwordKek(password, unb64(s.salt, 'salt'), { m, t, p }), unb64(s.nonce, 'nonce'), unb64(s.wrapped_key, 'wrapped_key'), WRAP_AAD);
    } catch {
      // wrong password for this stanza
    }
  }
  throw new Error('Wrong password');
}

/**
 * Decrypt an encrypted archive with a password or a secret key.
 * @param {Uint8Array} bytes
 * @param {{ password?: string, identity?: object }} options
 */
export function decryptArchive(bytes, options = {}) {
  const { header, prefix, aad, body } = parse(bytes);
  const fileKey = unwrapFileKey(header.recipients, options);
  const sealedSize = header.chunk_size + TAG;
  const count = Math.max(1, Math.ceil(body.length / sealedSize));
  const out = [];
  for (let i = 0; i < count; i++) {
    const sealed = body.subarray(i * sealedSize, (i + 1) * sealedSize);
    try {
      out.push(gcmOpen(fileKey, chunkNonce(prefix, i, i === count - 1), sealed, aad));
    } catch {
      throw new Error('Encrypted archive is corrupted, truncated, or has been modified');
    }
  }
  return Buffer.concat(out);
}
