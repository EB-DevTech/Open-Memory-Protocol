#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createServer } from '../src/server.js';
import { keyProviderFromEnv } from '../src/kms.js';

const HELP = `omp-server — reference Memory Host for the Open Memory Protocol

Usage:
  omp-server [--data ./omp-data] [--port 3000] [--host 127.0.0.1]
             [--tls-cert cert.pem --tls-key key.pem]

Environment:
  OMP_API_KEY      Use this API key instead of the generated one
  OMP_MASTER_KEY   Base64 32-byte master key (default: <data>/master.key)
  OMP_KEY_PROVIDER software (default), gcp-kms, or aws-kms
    gcp-kms: OMP_GCP_KMS_KEY=projects/P/locations/L/keyRings/R/cryptoKeys/K
    aws-kms: OMP_AWS_KMS_KEY_ID=<key id, alias, or ARN> and AWS_REGION

With --tls-cert and --tls-key the server speaks TLS 1.3 and prefers the hybrid
post-quantum key agreement X25519MLKEM768. Without them it serves plain HTTP on
127.0.0.1 and must sit behind a TLS terminator.
`;

const { values } = parseArgs({
  options: {
    data: { type: 'string', default: './omp-data' },
    port: { type: 'string', default: '3000' },
    host: { type: 'string' },
    'tls-cert': { type: 'string' },
    'tls-key': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(HELP);
} else {
  try {
    if (Boolean(values['tls-cert']) !== Boolean(values['tls-key'])) throw new Error('--tls-cert and --tls-key must be given together');
    const tls = values['tls-cert'] ? { cert: values['tls-cert'], key: values['tls-key'] } : undefined;
    const host = values.host ?? '127.0.0.1';
    if (!tls && !['127.0.0.1', '::1', 'localhost'].includes(host) && process.env.OMP_ALLOW_PLAINTEXT !== '1')
      throw new Error('Refusing to serve plain HTTP on a public address. Pass --tls-cert and --tls-key, or set OMP_ALLOW_PLAINTEXT=1 if a TLS terminator sits in front.');
    const { server, vault, newApiKey, keyProvider } = await createServer({ dataDir: values.data, apiKey: process.env.OMP_API_KEY, masterKey: process.env.OMP_MASTER_KEY, keyProvider: keyProviderFromEnv(), tls });
    server.listen(Number(values.port), host, () => {
      const c = vault.counts();
      console.log(`OMP Memory Host listening on ${tls ? 'https' : 'http'}://${host}:${values.port}`);
      console.log(`Vault: ${c.conversations} conversations, ${c.messages} messages, ${c.memories} memory records`);
      console.log(`Master key: ${keyProvider}`);
      if (tls) console.log('TLS 1.3, key agreement preference: X25519MLKEM768 (post-quantum hybrid), then X25519');
      else console.log('Plain HTTP. Put a TLS 1.3 terminator with X25519MLKEM768 in front before exposing this.');
      if (newApiKey) console.log(`\nAPI key (shown once, store it now):\n  ${newApiKey}\n`);
    });
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exitCode = 1;
  }
}
