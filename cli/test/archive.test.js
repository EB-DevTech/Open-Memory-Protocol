import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { convertExport } from '../src/connectors/chatgpt.js';
import { buildArchive } from '../src/archive.js';
import { validateArchive } from '../src/validate.js';

const data = JSON.parse(readFileSync(new URL('./fixtures/chatgpt-conversations.json', import.meta.url)));
const build = () => buildArchive({ conversations: convertExport(data).conversations, sourcePlatform: 'chatgpt' });

test('a converted archive validates', () => {
  const { bytes, manifest } = build();
  const r = validateArchive(bytes);
  assert.deepEqual(r.errors, []);
  assert.equal(r.valid, true);
  assert.equal(manifest.counts.conversations, 2);
  assert.equal(manifest.counts.messages, 7);
  assert.match(manifest.checksum, /^sha256:[0-9a-f]{64}$/);
});

test('tampering breaks the checksum', () => {
  const entries = unzipSync(build().bytes);
  const path = Object.keys(entries).find((p) => p.startsWith('conversations/'));
  const c = JSON.parse(Buffer.from(entries[path]).toString());
  c.title = 'changed';
  entries[path] = strToU8(JSON.stringify(c));
  const r = validateArchive(zipSync(entries));
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.includes('checksum')));
});

test('reports schema errors and wrong counts', () => {
  const entries = unzipSync(build().bytes);
  const path = Object.keys(entries).find((p) => p.startsWith('conversations/'));
  const c = JSON.parse(Buffer.from(entries[path]).toString());
  c.message_count = 99;
  delete c.messages[0].role;
  entries[path] = strToU8(JSON.stringify(c));
  const r = validateArchive(zipSync(entries));
  assert.equal(r.valid, false);
  assert.ok(r.errors.some((e) => e.includes("must have required property 'role'")));
});

test('rejects non-zip input and missing manifest', () => {
  assert.equal(validateArchive(strToU8('nope')).valid, false);
  assert.deepEqual(validateArchive(zipSync({ 'a.txt': strToU8('x') })).errors, ['manifest.json is missing']);
});
