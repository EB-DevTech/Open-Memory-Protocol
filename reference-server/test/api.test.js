import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { start, waitJob, conversation, memory, tmp } from './helpers.js';
import { validateArchive } from '../../cli/src/validate.js';
import { generateKeyPair, decryptArchive, isEncrypted } from '../../cli/src/encrypt.js';

test('conformance declaration is public; everything else needs the API key', async () => {
  const s = await start();
  const decl = await s.call('GET', '/.well-known/omp', undefined, { auth: null });
  assert.equal(decl.status, 200);
  assert.equal(decl.body.omp_version, '2.0');
  assert.deepEqual(decl.body.cryptography.key_agreement, ['X25519MLKEM768']);
  for (const auth of [null, 'omp_wrong']) {
    const r = await s.call('GET', '/conversations', undefined, { auth });
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'unauthorized');
  }
  assert.match(s.key, /^omp_/);
  await s.stop();
});

test('conversation lifecycle', async () => {
  const s = await start();
  const c = conversation({ tags: ['home'] });
  assert.equal((await s.call('POST', '/conversations', c)).status, 201);
  assert.equal((await s.call('POST', '/conversations', c)).status, 409);
  assert.deepEqual((await s.call('GET', `/conversations/${c.id}`)).body, c);

  const bad = await s.call('POST', '/conversations', { ...conversation(), message_count: 9 });
  assert.equal(bad.status, 400);
  const noRole = conversation();
  delete noRole.messages[0].role;
  assert.equal((await s.call('POST', '/conversations', noRole)).body.error.code, 'invalid_request');
  // A message id may not appear in two conversations.
  const thief = conversation();
  thief.messages[0].id = c.messages[0].id;
  assert.equal((await s.call('POST', '/conversations', thief)).status, 409);

  const patched = await s.call('PATCH', `/conversations/${c.id}`, { title: 'Spring garden', tags: ['home', 'garden'] });
  assert.equal(patched.body.title, 'Spring garden');
  assert.equal((await s.call('PATCH', `/conversations/${c.id}`, { platform: 'claude' })).status, 400);

  const delMsg = await s.call('DELETE', `/conversations/${c.id}/messages/${c.messages[0].id}`);
  assert.deepEqual(delMsg.body, { deleted: { messages: 1 } });
  assert.equal((await s.call('GET', `/conversations/${c.id}`)).body.message_count, 1);

  assert.deepEqual((await s.call('DELETE', `/conversations/${c.id}`)).body, { deleted: { conversations: 1, messages: 1 } });
  assert.equal((await s.call('GET', `/conversations/${c.id}`)).status, 404);
  assert.equal((await s.call('PUT', `/conversations/${c.id}`, {})).status, 405);
  assert.equal((await s.call('GET', '/nope')).status, 404);
  await s.stop();
});

test('listing filters and cursor pagination', async () => {
  const s = await start();
  const ids = [];
  for (let i = 0; i < 7; i++) {
    const c = conversation({ platform: i % 2 ? 'claude' : 'chatgpt', at: `2026-03-${10 + i}T09:00:00Z`, tags: i === 3 ? ['work'] : undefined });
    ids.push(c.id);
    await s.call('POST', '/conversations', c);
  }
  const seen = [];
  let cursor;
  let pages = 0;
  do {
    const r = await s.call('GET', `/conversations?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(r.body.data.every((c) => !('messages' in c)), true);
    seen.push(...r.body.data.map((c) => c.id));
    cursor = r.body.next_cursor;
    assert.equal(r.body.has_more, cursor !== null);
    pages++;
  } while (cursor);
  assert.equal(pages, 3);
  assert.deepEqual(seen, [...ids].reverse());

  assert.equal((await s.call('GET', '/conversations?platform=claude')).body.data.length, 3);
  assert.equal((await s.call('GET', '/conversations?tag=work')).body.data.length, 1);
  assert.equal((await s.call('GET', '/conversations?after=2026-03-14T00:00:00Z')).body.data.length, 3);
  assert.equal((await s.call('GET', '/conversations?limit=0')).status, 400);
  assert.equal((await s.call('GET', '/conversations?cursor=garbage')).status, 400);
  await s.stop();
});

test('memory records', async () => {
  const s = await start();
  const m = memory();
  assert.equal((await s.call('POST', '/memories', m)).status, 201);
  assert.equal((await s.call('POST', '/memories', m)).status, 409);
  assert.equal((await s.call('POST', '/memories', { ...memory(), record_type: 'nonsense' })).status, 400);
  const p = await s.call('PATCH', `/memories/${m.id}`, { active: false, tags: ['style'] });
  assert.equal(p.body.active, false);
  assert.ok(p.body.updated_at > m.updated_at);
  assert.equal((await s.call('PATCH', `/memories/${m.id}`, { id: randomUUID() })).status, 400);
  assert.equal((await s.call('GET', '/memories?active=false')).body.data.length, 1);
  assert.equal((await s.call('GET', '/memories?active=true')).body.data.length, 0);
  assert.equal((await s.call('GET', '/memories?type=preference')).body.data.length, 1);
  assert.equal((await s.call('DELETE', `/memories/${m.id}`)).status, 200);
  assert.equal((await s.call('GET', `/memories/${m.id}`)).status, 404);
  await s.stop();
});

test('keyword search returns platform, conversation context and timestamp', async () => {
  const s = await start();
  const c = conversation();
  await s.call('POST', '/conversations', c);
  await s.call('POST', '/conversations', conversation({ platform: 'claude', title: 'Tax notes', texts: ['Explain deductions'] }));
  await s.call('POST', '/memories', memory({ content: 'User grows peppers in Houston.' }));

  const r = await s.call('GET', '/search?q=PEPPERS');
  assert.deepEqual(r.body.data.map((x) => x.type).sort(), ['memory', 'message']);
  const hit = r.body.data.find((x) => x.type === 'message');
  assert.equal(hit.platform, 'chatgpt');
  assert.equal(hit.conversation_id, c.id);
  assert.equal(hit.conversation_title, 'Garden plan');
  assert.equal(hit.timestamp, c.messages[1].timestamp);
  assert.match(hit.snippet, /peppers/);

  assert.equal((await s.call('GET', '/search?q=plant houston')).body.data.length, 1);
  assert.equal((await s.call('GET', '/search?q=peppers&platform=claude')).body.data.length, 1);
  assert.equal((await s.call('GET', '/search?q=tax')).body.data[0].type, 'conversation');
  assert.equal((await s.call('GET', '/search?q=zzz')).body.data.length, 0);
  assert.equal((await s.call('GET', '/search')).status, 400);
  assert.equal((await s.call('GET', '/search?q=x&semantic=true')).status, 501);
  await s.stop();
});

test('backup produces a valid archive; restore skips what is already there', async () => {
  const a = await start();
  const c1 = conversation();
  const c2 = conversation({ platform: 'claude', title: 'Tax notes', texts: ['Explain deductions', 'Sure.'] });
  await a.call('POST', '/conversations', c1);
  await a.call('POST', '/conversations', c2);
  await a.call('POST', '/memories', memory());

  const started = await a.call('POST', '/backup');
  assert.equal(started.status, 202);
  const job = await waitJob(a.call, `/backup/${started.body.job_id}`);
  assert.equal(job.status, 'complete');
  assert.equal(job.manifest.counts.messages, 4);
  const archive = (await a.call('GET', job.download_url)).body;
  const check = validateArchive(archive);
  assert.deepEqual(check.errors, []);

  // Into an empty host: everything is imported.
  const b = await start();
  const r1 = await waitJob(b.call, `/restore/${(await b.call('POST', '/restore', archive, { raw: true })).body.job_id}`);
  assert.deepEqual(r1.summary, { conversations: { imported: 2, merged: 0, skipped: 0 }, messages: { imported: 4, skipped: 0 }, memories: { imported: 1, skipped: 0 }, errors: [] });
  assert.deepEqual((await b.call('GET', `/conversations/${c1.id}`)).body, c1);

  // Again: all duplicates, nothing overwritten.
  await b.call('PATCH', `/conversations/${c1.id}`, { title: 'Edited locally' });
  const r2 = await waitJob(b.call, `/restore/${(await b.call('POST', '/restore', archive, { raw: true })).body.job_id}`);
  assert.deepEqual(r2.summary.conversations, { imported: 0, merged: 0, skipped: 2 });
  assert.deepEqual(r2.summary.messages, { imported: 0, skipped: 4 });
  assert.equal((await b.call('GET', `/conversations/${c1.id}`)).body.title, 'Edited locally');

  // After losing one message, restore brings back only that message.
  await b.call('DELETE', `/conversations/${c2.id}/messages/${c2.messages[1].id}`);
  const r3 = await waitJob(b.call, `/restore/${(await b.call('POST', '/restore', archive, { raw: true })).body.job_id}`);
  assert.deepEqual(r3.summary.conversations, { imported: 0, merged: 1, skipped: 1 });
  assert.deepEqual(r3.summary.messages, { imported: 1, skipped: 3 });
  assert.deepEqual((await b.call('GET', `/conversations/${c2.id}`)).body.messages, c2.messages);

  // Invalid uploads fail the job with a clear error.
  const bad = await waitJob(b.call, `/restore/${(await b.call('POST', '/restore', Buffer.from('not a zip'), { raw: true })).body.job_id}`);
  assert.equal(bad.status, 'failed');
  assert.equal(bad.error.code, 'invalid_request');
  const tampered = Buffer.from(archive);
  tampered[120] ^= 1; // inside the first entry's compressed data
  assert.equal((await waitJob(b.call, `/restore/${(await b.call('POST', '/restore', tampered, { raw: true })).body.job_id}`)).status, 'failed');
  assert.equal((await b.call('GET', `/restore/${randomUUID()}`)).status, 404);
  await a.stop();
  await b.stop();
});

test('backup can be encrypted to a post-quantum public key', async () => {
  const s = await start();
  await s.call('POST', '/conversations', conversation());
  const keys = generateKeyPair();
  const job = await waitJob(s.call, `/backup/${(await s.call('POST', '/backup', { recipients: [keys.publicKey] })).body.job_id}`);
  assert.equal(job.encrypted, true);
  const enc = (await s.call('GET', job.download_url)).body;
  assert.ok(isEncrypted(enc));
  assert.equal(validateArchive(decryptArchive(enc, { identity: keys.secretKey })).valid, true);

  // The host refuses encrypted uploads: it does not hold the user's key.
  const r = await waitJob(s.call, `/restore/${(await s.call('POST', '/restore', enc, { raw: true })).body.job_id}`);
  assert.match(r.error.message, /encrypted/);
  const bad = await waitJob(s.call, `/backup/${(await s.call('POST', '/backup', { recipients: [{ nope: 1 }] })).body.job_id}`);
  assert.equal(bad.status, 'failed');
  await s.stop();
});

test('bulk delete confirms its scope first', async () => {
  const s = await start();
  for (let i = 0; i < 3; i++) await s.call('POST', '/conversations', conversation({ platform: i ? 'claude' : 'chatgpt', at: `2026-03-1${i}T09:00:00Z` }));
  await s.call('POST', '/memories', memory());

  assert.equal((await s.call('POST', '/delete', { filter: {} })).status, 400);
  const preview = await s.call('POST', '/delete', { filter: { platform: 'claude' } });
  assert.equal(preview.body.status, 'confirmation_required');
  assert.deepEqual(preview.body.scope, { conversations: 2, messages: 4, memories: 1 });
  assert.match(preview.body.message, /permanently delete 2 conversations containing 4 messages/);
  assert.equal((await s.call('GET', '/conversations')).body.data.length, 3);

  // A token for one scope does not authorize another, or a changed vault.
  assert.equal((await s.call('POST', '/delete', { filter: { all: true }, confirm: preview.body.confirm })).status, 409);
  await s.call('POST', '/conversations', conversation({ platform: 'claude' }));
  assert.equal((await s.call('POST', '/delete', { filter: { platform: 'claude' }, confirm: preview.body.confirm })).status, 409);

  const again = await s.call('POST', '/delete', { filter: { platform: 'claude' } });
  const done = await s.call('POST', '/delete', { filter: { platform: 'claude' }, confirm: again.body.confirm });
  assert.deepEqual(done.body, { status: 'deleted', deleted: { conversations: 3, messages: 6, memories: 1 } });
  assert.equal((await s.call('GET', '/conversations')).body.data.length, 1);
  await s.stop();
});

test('data is encrypted at rest, survives a restart, and full deletion replaces the key', async () => {
  const dataDir = tmp();
  const secret = 'zebra-quartz-1977-unmistakable';
  let s = await start({ dataDir });
  const key = s.key;
  const c = conversation({ title: secret, texts: [`my secret is ${secret}`, 'noted'] });
  await s.call('POST', '/conversations', c);
  await s.call('POST', '/memories', memory({ content: secret }));
  await s.stop();

  const onDisk = () => Buffer.concat(readdirSync(dataDir).map((f) => readFileSync(join(dataDir, f))));
  assert.equal(onDisk().includes(secret), false);
  assert.equal(onDisk().includes(key), false);

  s = await start({ dataDir, apiKey: key });
  assert.equal(s.newApiKey, undefined);
  assert.deepEqual((await s.call('GET', `/conversations/${c.id}`)).body, c);
  assert.equal((await s.call('GET', `/search?q=${secret}`)).body.data.length, 3);
  const wrappedBefore = s.vault.store.getMeta('data_key');

  const preview = await s.call('POST', '/delete', { filter: { all: true } });
  await s.call('POST', '/delete', { filter: { all: true }, confirm: preview.body.confirm });
  assert.deepEqual(s.vault.counts(), { conversations: 0, messages: 0, memories: 0 });
  assert.notEqual(s.vault.store.getMeta('data_key'), wrappedBefore);
  await s.stop();

  // A different master key cannot open the vault.
  await assert.rejects(() => start({ dataDir, masterKey: Buffer.alloc(32, 7).toString('base64') }), /master key does not match/);
});

test('oversized uploads are rejected with 413', async () => {
  const s = await start({ maxArchiveBytes: 1000 });
  const r = await s.call('POST', '/restore', Buffer.alloc(5000), { raw: true });
  assert.equal(r.status, 413);
  assert.equal(r.body.error.code, 'payload_too_large');
  await s.stop();
});
