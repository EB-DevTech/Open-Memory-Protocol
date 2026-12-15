import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { SoftwareKeyProvider } from './keys.js';
import { EncryptedStore } from './store.js';
import { Vault } from './vault.js';
import { createHandler } from './http.js';

export const IMPLEMENTATION = { name: 'omp-reference-server', version: '0.1.0' };
/** Hybrid post-quantum group first, classical fallback second (RFC 10024). */
export const TLS_GROUPS = 'X25519MLKEM768:X25519';

/**
 * Open (or create) a vault in `dataDir` and return an HTTP(S) server for it.
 *
 * @param {object} options
 * @param {string} options.dataDir
 * @param {string} [options.apiKey]     Use this API key instead of the stored one.
 * @param {string} [options.masterKey]  Base64 master key. Default: a key file in dataDir.
 * @param {object} [options.keyProvider] A key provider (see keys.js, kms.js). Overrides masterKey.
 * @param {{cert: string, key: string}} [options.tls]  Paths to a PEM certificate and key.
 */
export async function createServer({ dataDir, apiKey, masterKey, keyProvider, tls, maxArchiveBytes }) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  keyProvider ??= masterKey ? SoftwareKeyProvider.fromBase64(masterKey) : SoftwareKeyProvider.fromFile(join(dataDir, 'master.key'));
  const store = await EncryptedStore.open(join(dataDir, 'vault.db'), keyProvider);
  const providerName = JSON.parse(store.getMeta('data_key')).provider;

  let newApiKey;
  let apiKeyHash;
  if (apiKey) apiKeyHash = createHash('sha256').update(apiKey).digest();
  else if (store.getMeta('api_key_sha256')) apiKeyHash = Buffer.from(store.getMeta('api_key_sha256'), 'hex');
  else {
    // 256 bits of entropy, so a plain hash is enough: there is nothing to brute-force.
    newApiKey = `omp_${randomBytes(32).toString('base64url')}`;
    apiKeyHash = createHash('sha256').update(newApiKey).digest();
    store.setMeta('api_key_sha256', apiKeyHash.toString('hex'));
  }

  const vault = new Vault(store);
  const handler = createHandler({ vault, apiKeyHash, implementation: IMPLEMENTATION, keyProvider: providerName, maxArchiveBytes });
  const server = tls
    ? https.createServer({ cert: readFileSync(tls.cert), key: readFileSync(tls.key), minVersion: 'TLSv1.3', ecdhCurve: TLS_GROUPS }, handler)
    : http.createServer(handler);
  server.on('close', () => store.close());
  return { server, vault, newApiKey, keyProvider: providerName, tls: Boolean(tls) };
}
