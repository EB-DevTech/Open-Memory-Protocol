import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { convertExport } from '../src/connectors/chatgpt.js';
import { getValidators } from '../src/schemas.js';
import { isUuid } from '../src/ids.js';

const data = JSON.parse(readFileSync(new URL('./fixtures/chatgpt-conversations.json', import.meta.url)));

test('converts the branch the user last saw, in order', () => {
  const { conversations } = convertExport(data);
  const c = conversations[0];
  assert.equal(c.id, '11111111-2222-4333-8444-555555555555');
  assert.deepEqual(
    c.messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'tool', 'assistant'],
  );
  assert.ok(!JSON.stringify(c).includes('Old regenerated answer'));
  assert.equal(c.message_count, c.messages.length);
  assert.equal(c.model, 'gpt-4o');
});

test('keeps custom instructions, skips hidden scaffolding', () => {
  const { conversations, stats } = convertExport(data);
  const [sys] = conversations[0].messages;
  assert.equal(sys.content, 'I live in Houston.\n\nBe brief.');
  assert.equal(sys.extensions.chatgpt_content_type, 'user_editable_context');
  assert.equal(stats.skippedHidden, 1);
});

test('maps images, attachments, code and tool output', () => {
  const [, user, code, tool] = convertExport(data).conversations[0].messages;
  assert.deepEqual(user.content[0], { type: 'image', media_type: 'image/*', data: 'file-service://file-abc' });
  assert.deepEqual(user.content[1], { type: 'text', text: 'What should I plant here?' });
  assert.equal(user.attachments[0].filename, 'yard.png');
  assert.equal(user.model, null);
  assert.deepEqual(code.content, [{ type: 'code', language: 'text', text: 'print(10*12)' }]);
  assert.equal(code.extensions.chatgpt_recipient, 'python');
  assert.deepEqual(tool.content, [{ type: 'tool_result', tool_name: 'python', output: '120' }]);
});

test('derives stable UUIDs for non-UUID ids and falls back without current_node', () => {
  const a = convertExport(data).conversations[1];
  const b = convertExport(data).conversations[1];
  assert.ok(isUuid(a.id));
  assert.equal(a.id, b.id);
  assert.equal(a.extensions.chatgpt_conversation_id, 'not-a-uuid');
  assert.deepEqual(a.messages.map((m) => m.content), ['hi', 'hello']);
  assert.equal(a.updated_at, a.messages[1].timestamp);
});

test('every converted conversation passes the OMP schema', () => {
  const v = getValidators();
  for (const c of convertExport(data).conversations) assert.ok(v.conversation(c), JSON.stringify(v.conversation.errors));
});
