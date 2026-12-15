import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { encryptArchive, decryptArchive, generateKeyPair, isEncrypted, describeEncrypted, MAGIC } from '../src/encrypt.js';

const FAST = { m: 64, t: 1, p: 1 };
const data = randomBytes(200_000); // spans several chunks

test('password round trip', () => {
  const enc = encryptArchive(data, { password: 'correct horse', argon2: FAST });
  assert.ok(isEncrypted(enc));
  assert.ok(decryptArchive(enc, { password: 'correct horse' }).equals(data));
  assert.throws(() => decryptArchive(enc, { password: 'wrong' }), /Wrong password/);
  assert.throws(() => decryptArchive(enc, {}), /password is required/);
});

test('post-quantum key round trip', () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  assert.equal(Buffer.from(a.publicKey.key, 'base64').length, 1216);
  const enc = encryptArchive(data, { recipients: [a.publicKey] });
  assert.ok(decryptArchive(enc, { identity: a.secretKey }).equals(data));
  assert.throws(() => decryptArchive(enc, { identity: b.secretKey }), /cannot decrypt/);
  assert.throws(() => decryptArchive(enc, { password: 'x' }), /key file is required/);
});

test('several recipients and a password can all open one archive', () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  const enc = encryptArchive(data, { password: 'pw', recipients: [a.publicKey, b.publicKey], argon2: FAST });
  assert.ok(decryptArchive(enc, { identity: a.secretKey }).equals(data));
  assert.ok(decryptArchive(enc, { identity: b.secretKey }).equals(data));
  assert.ok(decryptArchive(enc, { password: 'pw' }).equals(data));
  assert.deepEqual(describeEncrypted(enc).map((r) => r.type), ['password', 'X-Wing', 'X-Wing']);
});

test('empty and exact-chunk inputs', () => {
  for (const size of [0, 1, 65536, 131072]) {
    const input = randomBytes(size);
    assert.ok(decryptArchive(encryptArchive(input, { password: 'pw', argon2: FAST }), { password: 'pw' }).equals(input));
  }
});

test('detects modification, truncation, reordering and header changes', () => {
  const enc = encryptArchive(data, { password: 'pw', argon2: FAST });
  const open = (bytes) => decryptArchive(bytes, { password: 'pw' });
  const flipped = Buffer.from(enc);
  flipped[flipped.length - 20] ^= 1;
  assert.throws(() => open(flipped), /corrupted/);
  assert.throws(() => open(enc.subarray(0, enc.length - 1)), /corrupted/);

  const headerLen = enc.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4 + headerLen;
  const sealed = 65536 + 16;
  // drop the final chunk
  assert.throws(() => open(enc.subarray(0, start + 3 * sealed)), /corrupted/);
  // swap the first two chunks
  const swapped = Buffer.concat([enc.subarray(0, start), enc.subarray(start + sealed, start + 2 * sealed), enc.subarray(start, start + sealed), enc.subarray(start + 2 * sealed)]);
  assert.throws(() => open(swapped), /corrupted/);
  // change the header without touching the wrapped key
  const header = JSON.parse(enc.subarray(MAGIC.length + 4, start).toString());
  header.note = 'x';
  const h = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  assert.throws(() => open(Buffer.concat([MAGIC, len, h, enc.subarray(start)])), /corrupted/);
});

test('rejects hostile headers', () => {
  const enc = encryptArchive(data, { password: 'pw', argon2: FAST });
  const start = MAGIC.length + 4 + enc.readUInt32BE(MAGIC.length);
  const rebuild = (mutate) => {
    const header = JSON.parse(enc.subarray(MAGIC.length + 4, start).toString());
    mutate(header);
    const h = Buffer.from(JSON.stringify(header));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(h.length);
    return Buffer.concat([MAGIC, len, h, enc.subarray(start)]);
  };
  assert.throws(() => decryptArchive(rebuild((h) => (h.recipients[0].m = 2 ** 30)), { password: 'pw' }), /Argon2id parameters/);
  assert.throws(() => decryptArchive(rebuild((h) => (h.chunk_size = 1)), { password: 'pw' }), /chunk size/);
  assert.throws(() => decryptArchive(rebuild((h) => (h.cipher = 'AES-256-CBC')), { password: 'pw' }), /Unsupported cipher/);
  assert.throws(() => decryptArchive(Buffer.from('PK\x03\x04'), { password: 'pw' }), /Not an OMP encrypted archive/);
});

test('encrypting twice gives different output', () => {
  const a = encryptArchive(data, { password: 'pw', argon2: FAST });
  const b = encryptArchive(data, { password: 'pw', argon2: FAST });
  assert.ok(!a.equals(b));
});
