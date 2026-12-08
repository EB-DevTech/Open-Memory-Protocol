import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';

const CONVERSATION_FILE = /(^|\/)conversations(-\d+)?\.json$/;

/**
 * Read a ChatGPT export: either the export .zip or its conversations.json.
 * Newer exports may split conversations across conversations-NNN.json files.
 */
export function readChatGPTExport(path) {
  const bytes = readFileSync(path);
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!isZip) return JSON.parse(bytes.toString('utf8'));
  const entries = unzipSync(bytes, { filter: (f) => CONVERSATION_FILE.test(f.name) });
  const names = Object.keys(entries).sort();
  if (names.length === 0) throw new Error('No conversations.json found in the ChatGPT export zip');
  return names.flatMap((n) => {
    const data = JSON.parse(strFromU8(entries[n]));
    return Array.isArray(data) ? data : [data];
  });
}
