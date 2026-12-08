import { toUuid } from '../ids.js';

export const PLATFORM = 'chatgpt';
const ROLES = new Set(['user', 'assistant', 'system', 'tool']);

const iso = (seconds) =>
  typeof seconds === 'number' && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : undefined;

/** Ordered node ids for the branch the user last saw (current_node back to the root). */
function linearize(conv) {
  const mapping = conv.mapping ?? {};
  const ids = [];
  if (conv.current_node && mapping[conv.current_node]) {
    const seen = new Set();
    for (let id = conv.current_node; id && mapping[id] && !seen.has(id); id = mapping[id].parent) {
      seen.add(id);
      ids.push(id);
    }
    return ids.reverse();
  }
  // No current_node: start at the root and follow the newest child.
  let id = Object.keys(mapping).find((k) => !mapping[k].parent);
  const seen = new Set();
  while (id && mapping[id] && !seen.has(id)) {
    seen.add(id);
    ids.push(id);
    const children = mapping[id].children ?? [];
    id = children[children.length - 1];
  }
  return ids;
}

function convertParts(parts, unmapped) {
  const blocks = [];
  for (const part of parts ?? []) {
    if (typeof part === 'string') {
      if (part) blocks.push({ type: 'text', text: part });
    } else if (part && part.content_type === 'image_asset_pointer') {
      blocks.push({ type: 'image', media_type: part.mime_type ?? 'image/*', data: part.asset_pointer });
    } else if (part && typeof part.text === 'string') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part) {
      unmapped.push(part);
    }
  }
  return blocks;
}

/** Map a ChatGPT content object to OMP content (string or content blocks). */
function convertContent(message, unmapped) {
  const c = message.content ?? {};
  switch (c.content_type) {
    case 'text':
      return (c.parts ?? []).filter((p) => typeof p === 'string').join('\n');
    case 'multimodal_text': {
      const blocks = convertParts(c.parts, unmapped);
      return blocks.length === 1 && blocks[0].type === 'text' ? blocks[0].text : blocks;
    }
    case 'code':
      return [{ type: 'code', language: c.language && c.language !== 'unknown' ? c.language : 'text', text: c.text ?? '' }];
    case 'execution_output':
      return [{ type: 'tool_result', tool_name: message.author?.name ?? 'python', output: c.text ?? '' }];
    case 'tether_quote':
      return [c.title, c.url, c.text].filter(Boolean).join('\n');
    case 'tether_browsing_display':
      return c.result ?? c.summary ?? '';
    case 'user_editable_context':
      return [c.user_profile, c.user_instructions].filter(Boolean).join('\n\n');
    case 'thoughts':
      return (c.thoughts ?? []).map((t) => [t.summary, t.content].filter(Boolean).join('\n')).join('\n\n');
    case 'reasoning_recap':
      return c.content ?? '';
    default:
      if (Array.isArray(c.parts)) {
        const blocks = convertParts(c.parts, unmapped);
        return blocks.every((b) => b.type === 'text') ? blocks.map((b) => b.text).join('\n') : blocks;
      }
      if (typeof c.text === 'string') return c.text;
      unmapped.push(c);
      return '';
  }
}

const isEmpty = (content) => (Array.isArray(content) ? content.length === 0 : !content || !content.trim());

function convertMessage(node, conv, fallbackTime, stats) {
  const m = node.message;
  const meta = m.metadata ?? {};
  const contentType = m.content?.content_type;
  // Hidden scaffolding messages, except custom instructions, which users care about.
  if (meta.is_visually_hidden_from_conversation && contentType !== 'user_editable_context') {
    stats.skippedHidden++;
    return null;
  }
  const unmapped = [];
  const content = convertContent(m, unmapped);
  const attachments = (meta.attachments ?? []).map((a) => ({
    filename: a.name ?? a.id ?? 'attachment',
    media_type: a.mime_type ?? 'application/octet-stream',
    ...(Number.isInteger(a.size) ? { size_bytes: a.size } : {}),
    data: `chatgpt-file://${a.id ?? a.name}`,
    source: 'user_upload',
  }));
  if (isEmpty(content) && attachments.length === 0) {
    stats.skippedEmpty++;
    return null;
  }

  let role = m.author?.role;
  if (contentType === 'user_editable_context') role = 'system';
  if (!ROLES.has(role)) {
    stats.unknownRoles++;
    role = 'assistant';
  }

  const extensions = { chatgpt_node_id: node.id };
  if (m.id && m.id !== node.id) extensions.chatgpt_message_id = m.id;
  if (contentType && contentType !== 'text') extensions.chatgpt_content_type = contentType;
  if (m.recipient && m.recipient !== 'all') extensions.chatgpt_recipient = m.recipient;
  if (m.author?.name) extensions.chatgpt_author_name = m.author.name;
  if (unmapped.length) {
    extensions.chatgpt_unmapped_parts = unmapped;
    stats.unmappedParts += unmapped.length;
  }

  const out = {
    id: toUuid(m.id ?? node.id, `chatgpt:${conv.id}:message`),
    role,
    content,
    timestamp: iso(m.create_time) ?? fallbackTime,
    model: role === 'assistant' ? meta.model_slug ?? null : null,
    platform: PLATFORM,
    extensions,
  };
  if (attachments.length) out.attachments = attachments;
  return out;
}

/**
 * Convert one ChatGPT conversation (an element of conversations.json) to an
 * OMP Conversation object.
 */
export function convertConversation(conv, stats = newStats()) {
  const sourceId = conv.conversation_id ?? conv.id;
  const id = toUuid(sourceId ?? JSON.stringify([conv.title, conv.create_time]), 'chatgpt:conversation');
  const created = iso(conv.create_time);
  const messages = [];
  let last = created;
  for (const nodeId of linearize(conv)) {
    const node = conv.mapping[nodeId];
    if (!node?.message) continue;
    const msg = convertMessage(node, { id }, last ?? created ?? new Date(0).toISOString(), stats);
    if (msg) {
      messages.push(msg);
      if (!last || msg.timestamp > last) last = msg.timestamp;
    }
  }
  const createdAt = created ?? messages[0]?.timestamp ?? new Date(0).toISOString();
  const models = new Set(messages.filter((m) => m.role === 'assistant' && m.model).map((m) => m.model));

  const extensions = {};
  if (sourceId && sourceId !== id) extensions.chatgpt_conversation_id = sourceId;
  for (const key of ['conversation_template_id', 'gizmo_id', 'is_archived', 'default_model_slug']) {
    if (conv[key] !== undefined && conv[key] !== null) extensions[`chatgpt_${key}`] = conv[key];
  }

  stats.conversations++;
  stats.messages += messages.length;
  return {
    id,
    title: conv.title ?? 'Untitled',
    created_at: createdAt,
    updated_at: iso(conv.update_time) ?? last ?? createdAt,
    platform: PLATFORM,
    model: models.size === 1 ? [...models][0] : null,
    message_count: messages.length,
    messages,
    ...(Object.keys(extensions).length ? { extensions } : {}),
  };
}

export function newStats() {
  return { conversations: 0, messages: 0, skippedHidden: 0, skippedEmpty: 0, unknownRoles: 0, unmappedParts: 0 };
}

/** Convert a parsed conversations.json array. */
export function convertExport(data) {
  if (!Array.isArray(data)) throw new Error('Expected conversations.json to contain an array of conversations');
  const stats = newStats();
  const conversations = data.map((conv) => convertConversation(conv, stats));
  return { conversations, stats };
}
