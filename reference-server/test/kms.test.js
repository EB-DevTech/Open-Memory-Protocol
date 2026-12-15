import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { GcpKmsKeyProvider, AwsKmsKeyProvider, signAwsRequest, keyProviderFromEnv } from '../src/kms.js';
import { start, conversation, tmp } from './helpers.js';

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const reply = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(typeof body === 'string' ? body : JSON.stringify(body));
        };
        handler(req, Buffer.concat(chunks).toString(), reply);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, host: `127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }));
  });
}

test('SigV4 matches the AWS published test vector (get-vanilla)', () => {
  const headers = signAwsRequest({
    method: 'GET',
    host: 'example.amazonaws.com',
    region: 'us-east-1',
    service: 'service',
    credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    now: new Date('2015-08-30T12:36:00Z'),
  });
  assert.equal(
    headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  );
});

const GCP_KEY = 'projects/p1/locations/us/keyRings/omp/cryptoKeys/vault';

/** A stand-in for Google Cloud KMS and the metadata server. */
async function mockGcp() {
  const state = { tokenRequests: 0, calls: [] };
  const blobs = new Map();
  const mock = await listen((req, body, reply) => {
    if (req.url === '/computeMetadata/v1/instance/service-accounts/default/token') {
      if (req.headers['metadata-flavor'] !== 'Google') return reply(403, {});
      state.tokenRequests++;
      return reply(200, { access_token: 'tok-1', expires_in: 3600 });
    }
    if (req.headers.authorization !== 'Bearer tok-1') return reply(401, { error: { message: 'bad token' } });
    const m = /^\/v1\/(.+):(encrypt|decrypt)$/.exec(req.url);
    if (!m) return reply(404, {});
    const p = JSON.parse(body);
    state.calls.push(m[2]);
    if (m[2] === 'encrypt') {
      const id = randomUUID();
      blobs.set(id, { key: m[1], plaintext: p.plaintext, aad: p.additionalAuthenticatedData });
      return reply(200, { ciphertext: Buffer.from(id).toString('base64') });
    }
    const blob = blobs.get(Buffer.from(p.ciphertext, 'base64').toString());
    if (!blob || blob.key !== m[1] || blob.aad !== p.additionalAuthenticatedData) return reply(400, { error: { message: 'Decryption failed' } });
    reply(200, { plaintext: blob.plaintext });
  });
  return { ...mock, state };
}

test('Google Cloud KMS provider wraps and unwraps through the REST API', async () => {
  const mock = await mockGcp();
  const kms = new GcpKmsKeyProvider({ keyName: GCP_KEY, endpoint: mock.url, metadataEndpoint: mock.url });
  const dataKey = randomBytes(32);
  const wrapped = await kms.wrap(dataKey);
  assert.equal(wrapped.provider, 'gcp-kms');
  assert.equal(wrapped.key, GCP_KEY);
  assert.equal(JSON.stringify(wrapped).includes(dataKey.toString('base64')), false);
  assert.ok((await kms.unwrap(wrapped)).equals(dataKey));
  assert.equal(mock.state.tokenRequests, 1, 'the access token is cached');

  const other = new GcpKmsKeyProvider({ keyName: `${GCP_KEY}2`, endpoint: mock.url, metadataEndpoint: mock.url });
  await assert.rejects(() => other.unwrap(wrapped), /configured for/);
  await assert.rejects(() => kms.unwrap({ ...wrapped, ciphertext: 'AAAA' }), /HTTP 400/);
  await assert.rejects(() => kms.unwrap({ provider: 'software' }), /not "gcp-kms"/);
  assert.throws(() => new GcpKmsKeyProvider({ keyName: 'my-key' }), /must look like/);
  await mock.close();
});

const AWS_CREDS = { accessKeyId: 'AKIDTEST', secretAccessKey: 'secret-for-tests', sessionToken: 'session-1' };

/** A stand-in for AWS KMS that checks the SigV4 signature on every request. */
async function mockAws() {
  const blobs = new Map();
  const state = { calls: [] };
  const mock = await listen((req, body, reply) => {
    const d = req.headers['x-amz-date'];
    const now = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
    const expected = signAwsRequest({
      method: req.method,
      host: req.headers.host,
      headers: { 'content-type': req.headers['content-type'], 'x-amz-target': req.headers['x-amz-target'] },
      body,
      region: 'eu-west-1',
      service: 'kms',
      credentials: AWS_CREDS,
      now,
    });
    if (req.headers.authorization !== expected.authorization || req.headers['x-amz-security-token'] !== AWS_CREDS.sessionToken)
      return reply(403, { __type: 'InvalidSignatureException' });
    const action = req.headers['x-amz-target'].replace('TrentService.', '');
    const p = JSON.parse(body);
    state.calls.push(action);
    if (action === 'Encrypt') {
      const id = randomUUID();
      blobs.set(id, { keyId: p.KeyId, plaintext: p.Plaintext, context: JSON.stringify(p.EncryptionContext) });
      return reply(200, { CiphertextBlob: Buffer.from(id).toString('base64'), KeyId: `arn:aws:kms:eu-west-1:111122223333:key/${p.KeyId}` });
    }
    const blob = blobs.get(Buffer.from(p.CiphertextBlob, 'base64').toString());
    if (!blob || blob.keyId !== p.KeyId || blob.context !== JSON.stringify(p.EncryptionContext)) return reply(400, { __type: 'InvalidCiphertextException' });
    reply(200, { Plaintext: blob.plaintext });
  });
  return { ...mock, state };
}

test('AWS KMS provider signs requests and round-trips the data key', async () => {
  const mock = await mockAws();
  const kms = new AwsKmsKeyProvider({ keyId: 'k-1', region: 'eu-west-1', credentials: AWS_CREDS, endpoint: mock.url });
  const dataKey = randomBytes(32);
  const wrapped = await kms.wrap(dataKey);
  assert.equal(wrapped.provider, 'aws-kms');
  assert.ok((await kms.unwrap(wrapped)).equals(dataKey));

  // Wrong secret: the service rejects the signature.
  const badCreds = new AwsKmsKeyProvider({ keyId: 'k-1', region: 'eu-west-1', credentials: { ...AWS_CREDS, secretAccessKey: 'nope' }, endpoint: mock.url });
  await assert.rejects(() => badCreds.wrap(dataKey), /HTTP 403/);
  // A different key cannot unwrap.
  const otherKey = new AwsKmsKeyProvider({ keyId: 'k-2', region: 'eu-west-1', credentials: AWS_CREDS, endpoint: mock.url });
  await assert.rejects(() => otherKey.unwrap(wrapped), /HTTP 400/);
  // Credentials come from the environment when not passed in.
  const fromEnv = new AwsKmsKeyProvider({ keyId: 'k-1', region: 'eu-west-1', endpoint: mock.url, env: { AWS_ACCESS_KEY_ID: AWS_CREDS.accessKeyId, AWS_SECRET_ACCESS_KEY: AWS_CREDS.secretAccessKey, AWS_SESSION_TOKEN: AWS_CREDS.sessionToken } });
  assert.ok((await fromEnv.unwrap(wrapped)).equals(dataKey));
  await mock.close();
});

test('AWS KMS provider reads instance-role credentials through IMDSv2', async () => {
  const kmsMock = await mockAws();
  let tokenCalls = 0;
  const imds = await listen((req, body, reply) => {
    if (req.method === 'PUT' && req.url === '/latest/api/token') {
      tokenCalls++;
      return reply(200, 'imds-token');
    }
    if (req.headers['x-aws-ec2-metadata-token'] !== 'imds-token') return reply(401, '');
    if (req.url === '/latest/meta-data/iam/security-credentials/') return reply(200, 'omp-role\n');
    if (req.url === '/latest/meta-data/iam/security-credentials/omp-role')
      return reply(200, { AccessKeyId: AWS_CREDS.accessKeyId, SecretAccessKey: AWS_CREDS.secretAccessKey, Token: AWS_CREDS.sessionToken, Expiration: new Date(Date.now() + 3600_000).toISOString() });
    reply(404, '');
  });
  const kms = new AwsKmsKeyProvider({ keyId: 'k-1', region: 'eu-west-1', endpoint: kmsMock.url, metadataEndpoint: imds.url, env: {} });
  const dataKey = randomBytes(32);
  assert.ok((await kms.unwrap(await kms.wrap(dataKey))).equals(dataKey));
  assert.equal(tokenCalls, 1, 'instance credentials are cached');
  await kmsMock.close();
  await imds.close();
});

test('a vault whose master key is in a KMS: restart, full delete, and KMS outage', async () => {
  const mock = await mockGcp();
  const provider = () => new GcpKmsKeyProvider({ keyName: GCP_KEY, endpoint: mock.url, metadataEndpoint: mock.url });
  const dataDir = tmp();
  let s = await start({ dataDir, keyProvider: provider() });
  const key = s.key;
  assert.equal((await s.call('GET', '/.well-known/omp')).body.cryptography.key_provider, 'gcp-kms');
  const c = conversation();
  await s.call('POST', '/conversations', c);
  await s.stop();

  s = await start({ dataDir, apiKey: key, keyProvider: provider() });
  assert.deepEqual((await s.call('GET', `/conversations/${c.id}`)).body, c);
  // Reads and writes never call the KMS: only start-up and key replacement do.
  assert.deepEqual(mock.state.calls, ['encrypt', 'decrypt']);

  const preview = await s.call('POST', '/delete', { filter: { all: true } });
  assert.equal((await s.call('POST', '/delete', { filter: { all: true }, confirm: preview.body.confirm })).body.status, 'deleted');
  assert.deepEqual(mock.state.calls, ['encrypt', 'decrypt', 'encrypt']);
  await s.call('POST', '/conversations', c);
  await s.stop();
  await mock.close();

  // With the KMS unreachable the vault cannot be opened, and a software key does not help.
  await assert.rejects(() => start({ dataDir, apiKey: key, keyProvider: provider() }), /Google Cloud/);
  await assert.rejects(() => start({ dataDir, apiKey: key }), /wrapped by provider "gcp-kms"/);
});

test('full delete keeps the data when the KMS cannot wrap a new key', async () => {
  const mock = await mockGcp();
  const s = await start({ keyProvider: new GcpKmsKeyProvider({ keyName: GCP_KEY, endpoint: mock.url, metadataEndpoint: mock.url }) });
  const c = conversation();
  await s.call('POST', '/conversations', c);
  const preview = await s.call('POST', '/delete', { filter: { all: true } });
  await mock.close();
  assert.equal((await s.call('POST', '/delete', { filter: { all: true }, confirm: preview.body.confirm })).status, 500);
  assert.deepEqual((await s.call('GET', `/conversations/${c.id}`)).body, c);
  await s.stop();
});

test('provider selection from the environment', () => {
  assert.equal(keyProviderFromEnv({}), undefined);
  assert.ok(keyProviderFromEnv({ OMP_KEY_PROVIDER: 'gcp-kms', OMP_GCP_KMS_KEY: GCP_KEY }) instanceof GcpKmsKeyProvider);
  assert.ok(keyProviderFromEnv({ OMP_KEY_PROVIDER: 'aws-kms', OMP_AWS_KMS_KEY_ID: 'alias/omp', AWS_REGION: 'us-east-1' }) instanceof AwsKmsKeyProvider);
  assert.throws(() => keyProviderFromEnv({ OMP_KEY_PROVIDER: 'aws-kms', OMP_AWS_KMS_KEY_ID: 'alias/omp' }), /region/);
  assert.throws(() => keyProviderFromEnv({ OMP_KEY_PROVIDER: 'azure' }), /Unknown/);
});
