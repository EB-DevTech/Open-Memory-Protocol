import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Key providers hold the master key and wrap the vault's data key.
 *
 * A provider implements (either may return a promise):
 *   wrap(dataKey: Buffer)  -> object   JSON-serializable wrapped key
 *   unwrap(wrapped: object) -> Buffer  the data key
 *
 * This file provides the software provider. kms.js provides Google Cloud KMS
 * and AWS KMS providers, where the master key never reaches this process.
 */
const AAD = Buffer.from('OMP vault data key', 'ascii');

export class SoftwareKeyProvider {
  /** @param {Buffer} masterKey 32 bytes */
  constructor(masterKey) {
    if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) throw new Error('Master key must be 32 bytes');
    this.masterKey = masterKey;
  }

  /** Load the master key from a file, creating it (owner-only) on first use. */
  static fromFile(path) {
    if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
    return new SoftwareKeyProvider(Buffer.from(readFileSync(path, 'utf8').trim(), 'base64'));
  }

  static fromBase64(value) {
    return new SoftwareKeyProvider(Buffer.from(value, 'base64'));
  }

  wrap(dataKey) {
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.masterKey, nonce);
    c.setAAD(AAD);
    const wrapped = Buffer.concat([c.update(dataKey), c.final(), c.getAuthTag()]);
    return { provider: 'software', alg: 'AES-256-GCM', nonce: nonce.toString('base64'), wrapped_key: wrapped.toString('base64') };
  }

  unwrap(obj) {
    if (obj?.provider !== 'software') throw new Error(`Vault key was wrapped by provider "${obj?.provider}", not "software"`);
    const sealed = Buffer.from(obj.wrapped_key, 'base64');
    const d = createDecipheriv('aes-256-gcm', this.masterKey, Buffer.from(obj.nonce, 'base64'));
    d.setAAD(AAD);
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    try {
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
    } catch {
      throw new Error('The master key does not match this vault');
    }
  }
}
