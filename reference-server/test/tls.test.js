import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import { join } from 'node:path';
import { createServer } from '../src/server.js';
import { tmp } from './helpers.js';

// X25519MLKEM768 needs OpenSSL 3.5 or later in the Node.js runtime.
const [major, minor] = process.versions.openssl.split('.').map(Number);
const hasHybrid = major > 3 || (major === 3 && minor >= 5);

function selfSigned(dir) {
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  return { key, cert };
}

function get(port, options) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: '127.0.0.1', port, path: '/.well-known/omp', rejectUnauthorized: false, agent: false, ...options }, (res) => {
      const protocol = res.socket.getProtocol();
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, protocol }));
    });
    req.on('error', reject);
  });
}

test('TLS 1.3 with post-quantum hybrid key agreement', { skip: hasHybrid ? false : 'runtime OpenSSL is older than 3.5' }, async () => {
  const dir = tmp();
  const { server } = await createServer({ dataDir: dir, tls: selfSigned(dir) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    // A client that offers only the hybrid group must succeed.
    const pq = await get(port, { ecdhCurve: 'X25519MLKEM768' });
    assert.deepEqual(pq, { status: 200, protocol: 'TLSv1.3' });
    // A classical-only client still connects, as the spec's logged fallback.
    assert.equal((await get(port, { ecdhCurve: 'X25519' })).status, 200);
    // TLS 1.2 is refused.
    await assert.rejects(() => get(port, { maxVersion: 'TLSv1.2' }));
    // A group the server does not offer is refused, so the first success was not a silent fallback.
    await assert.rejects(() => get(port, { ecdhCurve: 'secp521r1' }));
  } finally {
    await new Promise((r) => server.close(r));
  }
});
