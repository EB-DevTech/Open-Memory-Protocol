import { readArchive, computeChecksum } from './archive.js';
import { getValidators, formatErrors } from './schemas.js';

/**
 * Validate an .omp.zip against the OMP v2.0 schemas and archive rules (§4.4, §8.4).
 * Returns { valid, errors, warnings, counts }.
 */
export function validateArchive(bytes) {
  const errors = [];
  const warnings = [];
  const v = getValidators();
  let archive;
  try {
    archive = readArchive(bytes);
  } catch (e) {
    return { valid: false, errors: [`Not a readable ZIP file: ${e.message}`], warnings, counts: null };
  }
  const { entries, json } = archive;
  const parse = (p) => {
    try {
      return json(p);
    } catch (e) {
      errors.push(`${p}: invalid JSON (${e.message})`);
      return undefined;
    }
  };

  if (!entries['manifest.json']) {
    return { valid: false, errors: ['manifest.json is missing'], warnings, counts: null };
  }
  const manifest = parse('manifest.json');
  if (manifest && !v.manifest(manifest)) errors.push(...formatErrors(v.manifest.errors).map((e) => `manifest.json ${e}`));

  const counts = { conversations: 0, messages: 0, memories: 0, attachments: 0 };
  const seen = new Set();
  for (const path of Object.keys(entries).sort()) {
    if (path === 'manifest.json' || path.endsWith('/')) continue;
    if (path.startsWith('conversations/')) {
      const c = parse(path);
      if (!c) continue;
      counts.conversations++;
      if (!v.conversation(c)) {
        errors.push(...formatErrors(v.conversation.errors).map((e) => `${path} ${e}`));
        continue;
      }
      counts.messages += c.messages.length;
      if (path !== `conversations/${c.id}.json`) errors.push(`${path}: file name must be {id}.json (id is ${c.id})`);
      if (c.message_count !== c.messages.length)
        errors.push(`${path}: message_count is ${c.message_count} but there are ${c.messages.length} messages`);
      for (const m of c.messages) {
        if (seen.has(m.id)) errors.push(`${path}: duplicate message id ${m.id}`);
        seen.add(m.id);
      }
      if (seen.has(c.id)) errors.push(`${path}: duplicate id ${c.id}`);
      seen.add(c.id);
    } else if (path.startsWith('memories/')) {
      const m = parse(path);
      if (!m) continue;
      counts.memories++;
      if (!v.memory(m)) errors.push(...formatErrors(v.memory.errors).map((e) => `${path} ${e}`));
      else if (path !== `memories/${m.id}.json`) errors.push(`${path}: file name must be {id}.json (id is ${m.id})`);
    } else if (path.startsWith('attachments/')) {
      counts.attachments++;
    } else {
      warnings.push(`${path}: not part of the OMP archive layout`);
    }
  }

  if (manifest?.counts) {
    for (const key of Object.keys(counts)) {
      const declared = manifest.counts[key];
      if (declared !== undefined && declared !== counts[key])
        errors.push(`manifest.json counts.${key} is ${declared} but the archive has ${counts[key]}`);
    }
  }
  if (manifest?.checksum) {
    const actual = computeChecksum(entries);
    if (manifest.checksum !== actual) errors.push(`manifest.json checksum does not match archive contents (expected ${actual})`);
  }
  return { valid: errors.length === 0, errors, warnings, counts };
}
