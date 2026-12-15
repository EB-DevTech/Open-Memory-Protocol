import { createHmac, randomUUID } from 'node:crypto';
import { getValidators, formatErrors } from '../../cli/src/schemas.js';
import { buildArchive, readArchive } from '../../cli/src/archive.js';
import { validateArchive } from '../../cli/src/validate.js';
import { encryptArchive, isEncrypted } from '../../cli/src/encrypt.js';
import { invalid, notFound, conflict } from './errors.js';

const CONVERSATION_PATCH = ['title', 'tags', 'summary'];
const MEMORY_PATCH = ['content', 'tags', 'active', 'expires_at'];

/** Plain text of a message's content, for keyword search. */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => [b.text, b.output, b.filename].filter((x) => typeof x === 'string').join(' ')).join(' ');
}

const encodeCursor = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function decodeCursor(cursor) {
  if (cursor === undefined) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid('cursor is not valid');
  }
}

function parseLimit(limit) {
  if (limit === undefined) return 50;
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1) throw invalid('limit must be a positive integer');
  return Math.min(n, 200);
}

function parseDate(value, name) {
  if (value === undefined) return undefined;
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw invalid(`${name} must be an ISO 8601 date`);
  return new Date(t).toISOString();
}

/** Page a list already sorted newest first by (sortKey, id). */
function paginate(items, sortKey, { cursor, limit }) {
  const n = parseLimit(limit);
  const c = decodeCursor(cursor);
  let start = 0;
  if (c) {
    if (typeof c.k !== 'string' || typeof c.i !== 'string') throw invalid('cursor is not valid');
    start = items.findIndex((x) => x[sortKey] < c.k || (x[sortKey] === c.k && x.id < c.i));
    if (start === -1) start = items.length;
  }
  const page = items.slice(start, start + n);
  const hasMore = start + n < items.length;
  const last = page[page.length - 1];
  return { data: page, next_cursor: hasMore ? encodeCursor({ k: last[sortKey], i: last.id }) : null, has_more: hasMore };
}

const byNewest = (key) => (a, b) => (a[key] < b[key] ? 1 : a[key] > b[key] ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * A single user's Memory Vault: OMP operations over an encrypted store.
 *
 * Stored records are encrypted. A decrypted index (metadata and search text)
 * is held in process memory, which is what a confidential VM protects.
 */
export class Vault {
  constructor(store) {
    this.store = store;
    this.v = getValidators();
    this.conversations = new Map(); // id -> summary (conversation without messages) + _messages
    this.messageOwner = new Map(); // message id -> conversation id
    this.memories = new Map(); // id -> memory record
    for (const c of store.all('conversation')) this.#indexConversation(c);
    for (const m of store.all('memory')) this.memories.set(m.id, m);
  }

  #indexConversation(c) {
    const old = this.conversations.get(c.id);
    if (old) for (const m of old._messages) this.messageOwner.delete(m.id);
    const { messages, ...summary } = c;
    summary._messages = messages.map((m) => ({ id: m.id, role: m.role, timestamp: m.timestamp, text: messageText(m.content), lower: messageText(m.content).toLowerCase() }));
    for (const m of messages) this.messageOwner.set(m.id, c.id);
    this.conversations.set(c.id, summary);
  }

  #summary(entry) {
    const { _messages, ...summary } = entry;
    return summary;
  }

  #checkConversation(c) {
    if (!this.v.conversation(c)) throw invalid('Conversation does not match the OMP schema', { errors: formatErrors(this.v.conversation.errors) });
    if (c.message_count !== c.messages.length) throw invalid(`message_count is ${c.message_count} but there are ${c.messages.length} messages`);
    const seen = new Set();
    for (const m of c.messages) {
      if (seen.has(m.id)) throw invalid(`Duplicate message id ${m.id}`);
      seen.add(m.id);
    }
  }

  // ── Conversations ────────────────────────────────────────────────────────

  createConversation(c) {
    this.#checkConversation(c);
    if (this.conversations.has(c.id)) throw conflict(`Conversation ${c.id} already exists`);
    for (const m of c.messages) {
      if (this.messageOwner.has(m.id)) throw conflict(`Message ${m.id} already exists in conversation ${this.messageOwner.get(m.id)}`);
    }
    this.store.put('conversation', c.id, c);
    this.#indexConversation(c);
    return c;
  }

  getConversation(id) {
    if (!this.conversations.has(id)) throw notFound('Conversation');
    return this.store.get('conversation', id);
  }

  listConversations({ platform, tag, after, before, cursor, limit } = {}) {
    const a = parseDate(after, 'after');
    const b = parseDate(before, 'before');
    const items = [...this.conversations.values()]
      .filter((c) => (!platform || c.platform === platform) && (!tag || c.tags?.includes(tag)) && (!a || c.created_at >= a) && (!b || c.created_at < b))
      .sort(byNewest('created_at'));
    const page = paginate(items, 'created_at', { cursor, limit });
    return { ...page, data: page.data.map((c) => this.#summary(c)) };
  }

  updateConversation(id, patch) {
    const c = this.getConversation(id);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('Request body must be a JSON object');
    const unknown = Object.keys(patch).filter((k) => !CONVERSATION_PATCH.includes(k));
    if (unknown.length) throw invalid(`Only ${CONVERSATION_PATCH.join(', ')} can be updated`, { fields: unknown });
    const next = { ...c, ...patch };
    this.#checkConversation(next);
    this.store.put('conversation', id, next);
    this.#indexConversation(next);
    return next;
  }

  deleteConversation(id) {
    const entry = this.conversations.get(id);
    if (!entry) throw notFound('Conversation');
    this.store.delete('conversation', id);
    for (const m of entry._messages) this.messageOwner.delete(m.id);
    this.conversations.delete(id);
    return { deleted: { conversations: 1, messages: entry._messages.length } };
  }

  deleteMessage(conversationId, messageId) {
    const c = this.getConversation(conversationId);
    const messages = c.messages.filter((m) => m.id !== messageId);
    if (messages.length === c.messages.length) throw notFound('Message');
    const next = { ...c, messages, message_count: messages.length };
    this.store.put('conversation', c.id, next);
    this.#indexConversation(next);
    return { deleted: { messages: 1 } };
  }

  // ── Memory Records ───────────────────────────────────────────────────────

  #checkMemory(m) {
    if (!this.v.memory(m)) throw invalid('Memory Record does not match the OMP schema', { errors: formatErrors(this.v.memory.errors) });
  }

  createMemory(m) {
    this.#checkMemory(m);
    if (this.memories.has(m.id)) throw conflict(`Memory Record ${m.id} already exists`);
    this.store.put('memory', m.id, m);
    this.memories.set(m.id, m);
    return m;
  }

  getMemory(id) {
    const m = this.memories.get(id);
    if (!m) throw notFound('Memory Record');
    return m;
  }

  listMemories({ type, platform, tag, active, cursor, limit } = {}) {
    if (active !== undefined && active !== 'true' && active !== 'false') throw invalid('active must be true or false');
    const items = [...this.memories.values()]
      .filter((m) => (!type || m.record_type === type) && (!platform || m.platform === platform) && (!tag || m.tags?.includes(tag)) && (active === undefined || String(m.active) === active))
      .sort(byNewest('created_at'));
    return paginate(items, 'created_at', { cursor, limit });
  }

  updateMemory(id, patch) {
    const m = this.getMemory(id);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('Request body must be a JSON object');
    const unknown = Object.keys(patch).filter((k) => !MEMORY_PATCH.includes(k));
    if (unknown.length) throw invalid(`Only ${MEMORY_PATCH.join(', ')} can be updated`, { fields: unknown });
    const next = { ...m, ...patch, updated_at: new Date().toISOString() };
    if (patch.expires_at === null) delete next.expires_at;
    this.#checkMemory(next);
    this.store.put('memory', id, next);
    this.memories.set(id, next);
    return next;
  }

  deleteMemory(id) {
    if (!this.memories.has(id)) throw notFound('Memory Record');
    this.store.delete('memory', id);
    this.memories.delete(id);
    return { deleted: { memories: 1 } };
  }

  // ── Search (Section 5.5) ─────────────────────────────────────────────────

  search({ q, platform, after, before, cursor, limit } = {}) {
    if (typeof q !== 'string' || !q.trim()) throw invalid('q is required');
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const a = parseDate(after, 'after');
    const b = parseDate(before, 'before');
    const inRange = (t) => (!a || t >= a) && (!b || t < b);
    const matches = (text) => terms.every((t) => text.includes(t));
    const snippet = (text) => {
      const at = Math.max(0, text.toLowerCase().indexOf(terms[0]) - 60);
      return (at > 0 ? '…' : '') + text.slice(at, at + 200).trim() + (at + 200 < text.length ? '…' : '');
    };
    const results = [];
    for (const c of this.conversations.values()) {
      if (platform && c.platform !== platform) continue;
      const context = { conversation_id: c.id, conversation_title: c.title ?? null, platform: c.platform };
      if (c.title && matches(c.title.toLowerCase()) && inRange(c.created_at))
        results.push({ type: 'conversation', id: c.id, ...context, timestamp: c.created_at, snippet: c.title });
      for (const m of c._messages) {
        if (matches(m.lower) && inRange(m.timestamp))
          results.push({ type: 'message', id: m.id, ...context, role: m.role, timestamp: m.timestamp, snippet: snippet(m.text) });
      }
    }
    for (const m of this.memories.values()) {
      if (platform && m.platform !== platform) continue;
      if (matches(m.content.toLowerCase()) && inRange(m.created_at))
        results.push({ type: 'memory', id: m.id, conversation_id: m.source_conversations?.[0] ?? null, conversation_title: null, platform: m.platform ?? null, timestamp: m.created_at, snippet: snippet(m.content) });
    }
    results.sort(byNewest('timestamp'));
    return paginate(results, 'timestamp', { cursor, limit });
  }

  // ── Backup and restore (Sections 5.1, 5.2) ───────────────────────────────

  /** Build an OMP archive of the whole vault, optionally encrypted to recipient keys. */
  backup({ recipients } = {}) {
    if (recipients !== undefined && (!Array.isArray(recipients) || recipients.length === 0)) throw invalid('recipients must be a non-empty array of OMP public keys');
    const { bytes, manifest } = buildArchive({ conversations: [...this.store.all('conversation')], memories: [...this.memories.values()] });
    if (!recipients) return { bytes: Buffer.from(bytes), manifest, encrypted: false };
    try {
      return { bytes: encryptArchive(bytes, { recipients }), manifest, encrypted: true };
    } catch (e) {
      throw invalid(`Could not encrypt to the given recipients: ${e.message}`);
    }
  }

  /**
   * Import an OMP archive. Existing messages are never overwritten: a message
   * whose id is already present is skipped.
   */
  restore(bytes) {
    if (isEncrypted(bytes)) throw invalid('This archive is encrypted. Decrypt it with "omp decrypt" and upload the result.');
    const check = validateArchive(bytes);
    if (!check.valid) throw invalid('Not a valid OMP Archive', { errors: check.errors.slice(0, 50) });
    const { entries, json } = readArchive(bytes);
    const summary = {
      conversations: { imported: 0, merged: 0, skipped: 0 },
      messages: { imported: 0, skipped: 0 },
      memories: { imported: 0, skipped: 0 },
      errors: [],
    };
    this.store.transaction(() => {
      for (const path of Object.keys(entries).sort()) {
        if (path.startsWith('conversations/')) {
          const incoming = json(path);
          const existing = this.conversations.has(incoming.id) ? this.store.get('conversation', incoming.id) : undefined;
          const fresh = incoming.messages.filter((m) => !this.messageOwner.has(m.id));
          summary.messages.skipped += incoming.messages.length - fresh.length;
          if (existing) {
            if (fresh.length === 0) {
              summary.conversations.skipped++;
              continue;
            }
            const messages = [...existing.messages, ...fresh].sort((x, y) => (x.timestamp < y.timestamp ? -1 : x.timestamp > y.timestamp ? 1 : 0));
            const updated = existing.updated_at > incoming.updated_at ? existing.updated_at : incoming.updated_at;
            const next = { ...existing, messages, message_count: messages.length, updated_at: updated };
            this.store.put('conversation', next.id, next);
            this.#indexConversation(next);
            summary.conversations.merged++;
          } else if (fresh.length === 0 && incoming.messages.length > 0) {
            // Every message already lives in another conversation.
            summary.conversations.skipped++;
          } else {
            const next = { ...incoming, messages: fresh, message_count: fresh.length };
            this.store.put('conversation', next.id, next);
            this.#indexConversation(next);
            summary.conversations.imported++;
          }
          summary.messages.imported += fresh.length;
        } else if (path.startsWith('memories/')) {
          const m = json(path);
          if (this.memories.has(m.id)) summary.memories.skipped++;
          else {
            this.store.put('memory', m.id, m);
            this.memories.set(m.id, m);
            summary.memories.imported++;
          }
        }
      }
    });
    return summary;
  }

  // ── Delete (Section 5.4) ─────────────────────────────────────────────────

  counts() {
    let messages = 0;
    for (const c of this.conversations.values()) messages += c._messages.length;
    return { conversations: this.conversations.size, messages, memories: this.memories.size };
  }

  #selectForDelete(filter) {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw invalid('filter must be an object');
    const unknown = Object.keys(filter).filter((k) => !['all', 'platform', 'before', 'after'].includes(k));
    if (unknown.length) throw invalid('filter supports all, platform, before, after', { fields: unknown });
    const { all, platform } = filter;
    const before = parseDate(filter.before, 'before');
    const after = parseDate(filter.after, 'after');
    if (all !== true && !platform && !before && !after) throw invalid('filter must set all: true, or at least one of platform, before, after');
    if (all === true && (platform || before || after)) throw invalid('filter.all cannot be combined with other conditions');
    const hit = (x) => all === true || ((!platform || x.platform === platform) && (!before || x.created_at < before) && (!after || x.created_at >= after));
    const conversations = [...this.conversations.values()].filter(hit);
    const memories = [...this.memories.values()].filter(hit);
    const scope = { conversations: conversations.length, messages: conversations.reduce((n, c) => n + c._messages.length, 0), memories: memories.length };
    return { conversations, memories, scope, canonical: JSON.stringify({ all: all === true, platform: platform ?? null, before: before ?? null, after: after ?? null, scope }) };
  }

  /**
   * Bulk delete in two steps. Without `confirm`, returns the scope and a token.
   * With the token, deletes exactly that scope. If the vault changed in
   * between, the token no longer matches and a new preview is required.
   */
  async bulkDelete({ filter, confirm } = {}) {
    const sel = this.#selectForDelete(filter);
    const token = createHmac('sha256', this.store.dataKey).update(`delete:${sel.canonical}`).digest('hex').slice(0, 32);
    const message = `This will permanently delete ${sel.scope.conversations} conversations containing ${sel.scope.messages} messages, and ${sel.scope.memories} memory records.`;
    if (confirm === undefined) return { status: 'confirmation_required', scope: sel.scope, message: `${message} Repeat the request with "confirm" set to the token to proceed.`, confirm: token };
    if (confirm !== token) throw conflict('The confirmation token does not match the current scope. Request a new preview.', { scope: sel.scope });
    if (filter.all === true) {
      await this.store.destroyAll();
      this.conversations.clear();
      this.messageOwner.clear();
      this.memories.clear();
    } else {
      this.store.transaction(() => {
        for (const c of sel.conversations) this.deleteConversation(c.id);
        for (const m of sel.memories) this.deleteMemory(m.id);
      });
    }
    return { status: 'deleted', deleted: sel.scope };
  }
}

export const newJobId = () => randomUUID();
