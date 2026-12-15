import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { OmpError, invalid, notFound } from './errors.js';

const JSON_LIMIT = 16 * 1024 * 1024;
const JOB_TTL_MS = 15 * 60 * 1000;
const UUID = '[0-9a-fA-F-]{36}';

export const CRYPTOGRAPHY = {
  key_agreement: ['X25519MLKEM768'],
  encryption_at_rest: ['AES-256-GCM'],
  key_wrapping: ['AES-256-GCM'],
  archive_encryption: ['AES-256-GCM', 'X-Wing (ML-KEM-768 + X25519)'],
  signatures: [],
};

const sha256 = (s) => createHash('sha256').update(s).digest();

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) {
      req.resume();
      return reject(new OmpError(413, 'payload_too_large', `Request body exceeds the ${limit} byte limit`));
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        return reject(new OmpError(413, 'payload_too_large', `Request body exceeds the ${limit} byte limit`));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, { optional = false } = {}) {
  const body = await readBody(req, JSON_LIMIT);
  if (body.length === 0 && optional) return {};
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw invalid('Request body must be valid JSON');
  }
}

/**
 * Build the request handler for a vault.
 * @param {{ vault: import('./vault.js').Vault, apiKeyHash: Buffer, implementation: object, maxArchiveBytes?: number, tls?: boolean }} options
 */
export function createHandler({ vault, apiKeyHash, implementation, keyProvider = 'software', maxArchiveBytes = 256 * 1024 * 1024 }) {
  const jobs = new Map();

  function newJob(type, run) {
    const now = Date.now();
    for (const [id, j] of jobs) if (now - j.created > JOB_TTL_MS) jobs.delete(id);
    const job = { id: randomUUID(), type, status: 'running', created: now };
    jobs.set(job.id, job);
    setImmediate(() => {
      try {
        Object.assign(job, run(), { status: 'complete' });
      } catch (e) {
        job.status = 'failed';
        job.error = e instanceof OmpError ? { code: e.code, message: e.message, details: e.details } : { code: 'internal_error', message: 'Job failed', details: {} };
        if (!(e instanceof OmpError)) console.error(e);
      }
    });
    return job;
  }

  function getJob(type, id) {
    const job = jobs.get(id);
    if (!job || job.type !== type || Date.now() - job.created > JOB_TTL_MS) throw notFound('Job');
    return job;
  }

  const jobView = (job) => ({
    job_id: job.id,
    status: job.status,
    ...(job.type === 'backup' && job.status === 'complete'
      ? { download_url: `/backup/${job.id}/download`, encrypted: job.encrypted, size_bytes: job.bytes.length, manifest: job.manifest, expires_at: new Date(job.created + JOB_TTL_MS).toISOString() }
      : {}),
    ...(job.type === 'restore' && job.status === 'complete' ? { summary: job.summary } : {}),
    ...(job.status === 'failed' ? { error: job.error } : {}),
  });

  const routes = [
    ['POST', '/conversations', async (req) => [201, vault.createConversation(await readJson(req))]],
    ['GET', '/conversations', (req, m, q) => [200, vault.listConversations(q)]],
    ['GET', `/conversations/(${UUID})`, (req, m) => [200, vault.getConversation(m[1])]],
    ['PATCH', `/conversations/(${UUID})`, async (req, m) => [200, vault.updateConversation(m[1], await readJson(req))]],
    ['DELETE', `/conversations/(${UUID})`, (req, m) => [200, vault.deleteConversation(m[1])]],
    ['DELETE', `/conversations/(${UUID})/messages/(${UUID})`, (req, m) => [200, vault.deleteMessage(m[1], m[2])]],

    ['POST', '/memories', async (req) => [201, vault.createMemory(await readJson(req))]],
    ['GET', '/memories', (req, m, q) => [200, vault.listMemories(q)]],
    ['GET', `/memories/(${UUID})`, (req, m) => [200, vault.getMemory(m[1])]],
    ['PATCH', `/memories/(${UUID})`, async (req, m) => [200, vault.updateMemory(m[1], await readJson(req))]],
    ['DELETE', `/memories/(${UUID})`, (req, m) => [200, vault.deleteMemory(m[1])]],

    ['GET', '/search', (req, m, q) => {
      if (q.semantic === 'true') throw new OmpError(501, 'not_implemented', 'Semantic search is not available on this Memory Host');
      return [200, vault.search(q)];
    }],

    ['POST', '/backup', async (req) => {
      const { recipients } = await readJson(req, { optional: true });
      return [202, jobView(newJob('backup', () => vault.backup({ recipients })))];
    }],
    ['GET', `/backup/(${UUID})`, (req, m) => [200, jobView(getJob('backup', m[1]))]],
    ['GET', `/backup/(${UUID})/download`, (req, m) => {
      const job = getJob('backup', m[1]);
      if (job.status !== 'complete') throw new OmpError(409, 'conflict', 'Backup is not complete');
      return [200, job.bytes, { 'content-type': job.encrypted ? 'application/octet-stream' : 'application/zip', 'content-disposition': `attachment; filename="omp-backup.omp.zip${job.encrypted ? '.enc' : ''}"` }];
    }],
    ['POST', '/restore', async (req) => {
      const bytes = await readBody(req, maxArchiveBytes);
      if (bytes.length === 0) throw invalid('Request body must be an OMP Archive');
      return [202, jobView(newJob('restore', () => ({ summary: vault.restore(bytes) })))];
    }],
    ['GET', `/restore/(${UUID})`, (req, m) => [200, jobView(getJob('restore', m[1]))]],

    ['POST', '/delete', async (req) => [200, await vault.bulkDelete(await readJson(req))]],
  ].map(([method, pattern, fn]) => ({ method, re: new RegExp(`^${pattern}$`), fn }));

  function authorized(req) {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    return token.length > 0 && timingSafeEqual(sha256(token), apiKeyHash);
  }

  function send(res, status, body, headers = {}) {
    const isBytes = Buffer.isBuffer(body);
    const payload = isBytes ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers, 'content-length': payload.length });
    res.end(payload);
  }

  const fail = (res, e) => send(res, e.status, { error: { code: e.code, message: e.message, details: e.details } }, e.status === 401 ? { 'www-authenticate': 'Bearer' } : {});

  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

      if (req.method === 'GET' && path === '/.well-known/omp') {
        return send(res, 200, {
          omp_version: '2.0',
          conformance_level: 'portable',
          implementation,
          capabilities: ['backup', 'restore', 'delete', 'search', 'encrypted_backup'],
          connectors: [],
          compliance_profiles: [],
          cryptography: { ...CRYPTOGRAPHY, key_provider: keyProvider },
        });
      }
      if (!authorized(req)) throw new OmpError(401, 'unauthorized', 'Missing or invalid credentials');

      const candidates = routes.filter((r) => r.re.test(path));
      if (candidates.length === 0) throw notFound('Endpoint');
      const route = candidates.find((r) => r.method === req.method);
      if (!route) return fail(res, new OmpError(405, 'method_not_allowed', `${req.method} is not supported on ${path}`));
      const [status, body, headers] = await route.fn(req, route.re.exec(path), Object.fromEntries(url.searchParams));
      send(res, status, body, headers);
    } catch (e) {
      if (e instanceof OmpError) return fail(res, e);
      console.error(e);
      fail(res, new OmpError(500, 'internal_error', 'Server error. Retry with backoff.'));
    }
  };
}
