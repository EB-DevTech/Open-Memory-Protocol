import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from '../src/server.js';

export const tmp = () => mkdtempSync(join(tmpdir(), 'omp-server-'));

export async function start(options = {}) {
  const dataDir = options.dataDir ?? tmp();
  const made = await createServer({ dataDir, ...options });
  await new Promise((r) => made.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${made.server.address().port}`;
  const key = options.apiKey ?? made.newApiKey;
  const call = async (method, path, body, { auth = key, raw = false } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const stop = () => new Promise((r) => made.server.close(r));
  return { ...made, dataDir, base, key, call, stop };
}

export async function waitJob(call, path) {
  for (let i = 0; i < 200; i++) {
    const r = await call('GET', path);
    if (r.body.status !== 'running') return r.body;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('job did not finish');
}

export function conversation({ platform = 'chatgpt', title = 'Garden plan', texts = ['What should I plant in Houston?', 'Try peppers and okra.'], at = '2026-03-15T09:30:00Z', tags } = {}) {
  const t0 = Date.parse(at);
  const messages = texts.map((content, i) => ({
    id: randomUUID(),
    role: i % 2 ? 'assistant' : 'user',
    content,
    timestamp: new Date(t0 + i * 1000).toISOString(),
    model: i % 2 ? 'gpt-4o' : null,
    platform,
  }));
  return { id: randomUUID(), title, created_at: new Date(t0).toISOString(), updated_at: messages.at(-1)?.timestamp ?? new Date(t0).toISOString(), platform, model: 'gpt-4o', message_count: messages.length, ...(tags ? { tags } : {}), messages };
}

export function memory({ content = 'User prefers short answers.', platform = 'claude', at = '2026-03-16T10:00:00Z' } = {}) {
  return { id: randomUUID(), record_type: 'preference', content, created_at: at, updated_at: at, platform, active: true };
}
