import { createHash, createHmac } from 'node:crypto';

/**
 * Cloud KMS key providers. The master key stays inside the cloud provider's
 * key service; this process only ever sees the vault's data key, and only in
 * memory. Both providers use symmetric AES-256 KMS keys, which are
 * quantum-resistant, and implement the same interface as SoftwareKeyProvider:
 *
 *   wrap(dataKey: Buffer)   -> Promise<object>
 *   unwrap(wrapped: object) -> Promise<Buffer>
 *
 * They call the REST APIs directly, so the server needs no cloud SDK.
 */
const PURPOSE = 'omp-vault-data-key';
const TIMEOUT_MS = 10_000;

async function request(fetchImpl, url, init, what) {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`${what} failed: ${e.name === 'TimeoutError' ? 'timed out' : e.message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} failed with HTTP ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} returned a response that is not JSON`);
  }
}

// ── Google Cloud KMS ───────────────────────────────────────────────────────

const GCP_KEY = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;

export class GcpKmsKeyProvider {
  /**
   * @param {object} options
   * @param {string} options.keyName  projects/P/locations/L/keyRings/R/cryptoKeys/K
   * @param {string} [options.accessToken]  Fixed OAuth token. Default: the instance metadata server.
   */
  constructor({ keyName, accessToken, endpoint = 'https://cloudkms.googleapis.com', metadataEndpoint = 'http://metadata.google.internal', fetch: fetchImpl = fetch }) {
    if (!GCP_KEY.test(keyName ?? '')) throw new Error('Google Cloud KMS key must look like projects/P/locations/L/keyRings/R/cryptoKeys/K');
    Object.assign(this, { keyName, accessToken, endpoint, metadataEndpoint, fetch: fetchImpl });
    this.cached = undefined;
  }

  async #token() {
    if (this.accessToken) return this.accessToken;
    if (this.cached && this.cached.expires > Date.now() + 60_000) return this.cached.token;
    const r = await request(this.fetch, `${this.metadataEndpoint}/computeMetadata/v1/instance/service-accounts/default/token`, { headers: { 'Metadata-Flavor': 'Google' } }, 'Google Cloud metadata token request');
    if (typeof r.access_token !== 'string') throw new Error('Google Cloud metadata server returned no access token');
    this.cached = { token: r.access_token, expires: Date.now() + (Number(r.expires_in) || 0) * 1000 };
    return r.access_token;
  }

  async #call(action, body) {
    return request(this.fetch, `${this.endpoint}/v1/${this.keyName}:${action}`, { method: 'POST', headers: { authorization: `Bearer ${await this.#token()}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }, `Google Cloud KMS ${action}`);
  }

  async wrap(dataKey) {
    const r = await this.#call('encrypt', { plaintext: dataKey.toString('base64'), additionalAuthenticatedData: Buffer.from(PURPOSE).toString('base64') });
    if (typeof r.ciphertext !== 'string') throw new Error('Google Cloud KMS encrypt returned no ciphertext');
    return { provider: 'gcp-kms', key: this.keyName, ciphertext: r.ciphertext };
  }

  async unwrap(obj) {
    if (obj?.provider !== 'gcp-kms') throw new Error(`Vault key was wrapped by provider "${obj?.provider}", not "gcp-kms"`);
    if (obj.key !== this.keyName) throw new Error(`Vault key was wrapped by ${obj.key}, but this server is configured for ${this.keyName}`);
    const r = await this.#call('decrypt', { ciphertext: obj.ciphertext, additionalAuthenticatedData: Buffer.from(PURPOSE).toString('base64') });
    const key = Buffer.from(r.plaintext ?? '', 'base64');
    if (key.length !== 32) throw new Error('Google Cloud KMS decrypt did not return a 32-byte key');
    return key;
  }
}

// ── AWS KMS ────────────────────────────────────────────────────────────────

const sha256hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * AWS Signature Version 4 for a request with no query string.
 * Returns the headers to send, including Authorization.
 */
export function signAwsRequest({ method, host, path = '/', headers = {}, body = '', region, service, credentials, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const all = { ...headers, host, 'x-amz-date': amzDate };
  if (credentials.sessionToken) all['x-amz-security-token'] = credentials.sessionToken;
  const names = Object.keys(all).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const canonical = [method, path, '', ...names.map((n) => `${n}:${lower[n]}`), '', names.join(';'), sha256hex(body)].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  const { host: _host, ...sendable } = lower;
  return { ...sendable, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

export class AwsKmsKeyProvider {
  /**
   * @param {object} options
   * @param {string} options.keyId   Key id, alias, or ARN of a symmetric KMS key
   * @param {string} options.region
   * @param {{accessKeyId: string, secretAccessKey: string, sessionToken?: string}} [options.credentials]
   *        Default: AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN, then the EC2 instance role.
   */
  constructor({ keyId, region, credentials, endpoint, metadataEndpoint = 'http://169.254.169.254', env = process.env, fetch: fetchImpl = fetch }) {
    if (!keyId) throw new Error('AWS KMS key id is required');
    if (!/^[a-z0-9-]+$/.test(region ?? '')) throw new Error('AWS region is required');
    Object.assign(this, { keyId, region, credentials, metadataEndpoint, env, fetch: fetchImpl });
    this.endpoint = new URL(endpoint ?? `https://kms.${region}.amazonaws.com`);
    this.cached = undefined;
  }

  async #credentials() {
    if (this.credentials) return this.credentials;
    if (this.env.AWS_ACCESS_KEY_ID && this.env.AWS_SECRET_ACCESS_KEY)
      return { accessKeyId: this.env.AWS_ACCESS_KEY_ID, secretAccessKey: this.env.AWS_SECRET_ACCESS_KEY, sessionToken: this.env.AWS_SESSION_TOKEN };
    if (this.cached && this.cached.expires > Date.now() + 60_000) return this.cached.credentials;
    // EC2 instance role through IMDSv2.
    const base = `${this.metadataEndpoint}/latest`;
    let token;
    try {
      const res = await this.fetch(`${base}/api/token`, { method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '300' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      token = await res.text();
      const headers = { 'x-aws-ec2-metadata-token': token };
      const roleRes = await this.fetch(`${base}/meta-data/iam/security-credentials/`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!roleRes.ok) throw new Error(`HTTP ${roleRes.status}`);
      const role = (await roleRes.text()).trim().split('\n')[0];
      const c = await request(this.fetch, `${base}/meta-data/iam/security-credentials/${role}`, { headers }, 'AWS instance credentials request');
      this.cached = { credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.Token }, expires: Date.parse(c.Expiration) || 0 };
      return this.cached.credentials;
    } catch (e) {
      throw new Error(`No AWS credentials: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or run on an instance with a role (${e.message})`);
    }
  }

  async #call(action, payload) {
    const body = JSON.stringify(payload);
    const headers = signAwsRequest({
      method: 'POST',
      host: this.endpoint.host,
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `TrentService.${action}` },
      body,
      region: this.region,
      service: 'kms',
      credentials: await this.#credentials(),
    });
    return request(this.fetch, this.endpoint.href, { method: 'POST', headers, body }, `AWS KMS ${action}`);
  }

  async wrap(dataKey) {
    const r = await this.#call('Encrypt', { KeyId: this.keyId, Plaintext: dataKey.toString('base64'), EncryptionContext: { purpose: PURPOSE } });
    if (typeof r.CiphertextBlob !== 'string') throw new Error('AWS KMS Encrypt returned no ciphertext');
    return { provider: 'aws-kms', key: r.KeyId ?? this.keyId, region: this.region, ciphertext: r.CiphertextBlob };
  }

  async unwrap(obj) {
    if (obj?.provider !== 'aws-kms') throw new Error(`Vault key was wrapped by provider "${obj?.provider}", not "aws-kms"`);
    // KeyId pins the decrypt to the configured key, so a ciphertext from another key is refused.
    const r = await this.#call('Decrypt', { KeyId: this.keyId, CiphertextBlob: obj.ciphertext, EncryptionContext: { purpose: PURPOSE } });
    const key = Buffer.from(r.Plaintext ?? '', 'base64');
    if (key.length !== 32) throw new Error('AWS KMS Decrypt did not return a 32-byte key');
    return key;
  }
}

/** Build the key provider named by the environment. Returns undefined for the default software provider. */
export function keyProviderFromEnv(env = process.env) {
  const name = env.OMP_KEY_PROVIDER ?? 'software';
  if (name === 'software') return undefined;
  if (name === 'gcp-kms') return new GcpKmsKeyProvider({ keyName: env.OMP_GCP_KMS_KEY, accessToken: env.OMP_GCP_ACCESS_TOKEN });
  if (name === 'aws-kms') return new AwsKmsKeyProvider({ keyId: env.OMP_AWS_KMS_KEY_ID, region: env.AWS_REGION ?? env.AWS_DEFAULT_REGION, env });
  throw new Error(`Unknown OMP_KEY_PROVIDER "${name}". Use software, gcp-kms, or aws-kms.`);
}
