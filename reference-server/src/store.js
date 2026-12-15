import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/**
 * Encrypted record store. Every record is a JSON document sealed with
 * AES-256-GCM under the vault's data key. Only the record kind and id are
 * stored in the clear; they are bound to the ciphertext as associated data, so
 * a record cannot be swapped for another.
 */
export class EncryptedStore {
  /** Use EncryptedStore.open(), which unwraps or creates the data key first. */
  constructor(db, keyProvider, dataKey) {
    this.db = db;
    this.keyProvider = keyProvider;
    this.dataKey = dataKey;
    this.stmt = {
      put: db.prepare('INSERT INTO records (kind, id, nonce, body) VALUES (?, ?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET nonce = excluded.nonce, body = excluded.body'),
      get: db.prepare('SELECT nonce, body FROM records WHERE kind = ? AND id = ?'),
      del: db.prepare('DELETE FROM records WHERE kind = ? AND id = ?'),
      all: db.prepare('SELECT id, nonce, body FROM records WHERE kind = ?'),
    };
  }

  /**
   * Open or create a store. The key provider may be local or a cloud KMS, so
   * wrapping and unwrapping the data key is asynchronous.
   */
  static async open(path, keyProvider) {
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS records (
          kind TEXT NOT NULL, id TEXT NOT NULL, nonce BLOB NOT NULL, body BLOB NOT NULL,
          PRIMARY KEY (kind, id)
        );
      `);
      const store = new EncryptedStore(db, keyProvider, undefined);
      const wrapped = store.getMeta('data_key');
      if (wrapped) store.dataKey = await keyProvider.unwrap(JSON.parse(wrapped));
      else {
        const dataKey = randomBytes(32);
        store.setMeta('data_key', JSON.stringify(await keyProvider.wrap(dataKey)));
        store.dataKey = dataKey;
      }
      return store;
    } catch (e) {
      db.close();
      throw e;
    }
  }

  getMeta(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  #seal(kind, id, value) {
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.dataKey, nonce);
    c.setAAD(Buffer.from(`${kind}:${id}`, 'utf8'));
    const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]);
    return { nonce, body };
  }

  #open(kind, id, nonce, body) {
    const sealed = Buffer.from(body);
    const d = createDecipheriv('aes-256-gcm', this.dataKey, Buffer.from(nonce));
    d.setAAD(Buffer.from(`${kind}:${id}`, 'utf8'));
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return JSON.parse(Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]).toString('utf8'));
  }

  put(kind, id, value) {
    const { nonce, body } = this.#seal(kind, id, value);
    this.stmt.put.run(kind, id, nonce, body);
  }

  get(kind, id) {
    const row = this.stmt.get.get(kind, id);
    return row ? this.#open(kind, id, row.nonce, row.body) : undefined;
  }

  delete(kind, id) {
    this.stmt.del.run(kind, id);
  }

  *all(kind) {
    for (const row of this.stmt.all.all(kind)) yield this.#open(kind, row.id, row.nonce, row.body);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Remove every record and replace the data key, so anything that survives in
   * old disk blocks or file-system snapshots can no longer be decrypted.
   * The new key is wrapped first: if the key service is down, nothing is deleted.
   */
  async destroyAll() {
    const dataKey = randomBytes(32);
    const wrapped = JSON.stringify(await this.keyProvider.wrap(dataKey));
    this.transaction(() => {
      this.db.exec('DELETE FROM records');
      this.setMeta('data_key', wrapped);
    });
    this.dataKey = dataKey;
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.exec('VACUUM');
  }

  close() {
    this.db.close();
  }
}
