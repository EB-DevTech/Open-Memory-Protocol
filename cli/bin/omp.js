#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { parseArgs } from 'node:util';
import { readChatGPTExport } from '../src/input.js';
import { convertExport } from '../src/connectors/chatgpt.js';
import { buildArchive } from '../src/archive.js';
import { validateArchive } from '../src/validate.js';
import { getValidators, formatErrors } from '../src/schemas.js';

const HELP = `omp — Open Memory Protocol CLI

Usage:
  omp convert chatgpt <export.zip | conversations.json> [-o out.omp.zip]
  omp validate <archive.omp.zip>
  omp validate-examples <spec-dir>

Options:
  -o, --output   Output archive path (default: chatgpt-backup.omp.zip)
  -h, --help     Show this help
`;

const fmt = (n) => n.toLocaleString('en-US');

function convert(platform, input, output) {
  if (platform !== 'chatgpt') throw new Error(`Unsupported platform "${platform}". Supported: chatgpt`);
  if (!input) throw new Error('Missing input file');
  const { conversations, stats } = convertExport(readChatGPTExport(input));
  const { bytes, manifest } = buildArchive({ conversations, sourcePlatform: 'chatgpt' });
  writeFileSync(output, bytes);
  console.log(`✓ Wrote ${output}: ${fmt(manifest.counts.conversations)} conversations, ${fmt(manifest.counts.messages)} messages`);
  const notes = [];
  if (stats.skippedHidden) notes.push(`${fmt(stats.skippedHidden)} hidden system messages skipped`);
  if (stats.skippedEmpty) notes.push(`${fmt(stats.skippedEmpty)} empty messages skipped`);
  if (stats.unmappedParts) notes.push(`${fmt(stats.unmappedParts)} unrecognized content parts kept in extensions`);
  if (notes.length) console.log(`  ${notes.join('; ')}`);
}

function validate(path) {
  if (!path) throw new Error('Missing archive path');
  const r = validateArchive(readFileSync(path));
  for (const w of r.warnings) console.warn(`! ${w}`);
  if (r.valid) {
    console.log(`✓ Valid OMP Archive: ${fmt(r.counts.conversations)} conversations, ${fmt(r.counts.messages)} messages`);
    return 0;
  }
  console.error(`✗ Invalid OMP Archive (${r.errors.length} errors)`);
  for (const e of r.errors.slice(0, 50)) console.error(`  ${e}`);
  if (r.errors.length > 50) console.error(`  … and ${r.errors.length - 50} more`);
  return 1;
}

/** Validate spec/examples/*.json against the matching schema (used by CI). */
function validateExamples(specDir) {
  const v = getValidators();
  const byName = { 'conversation.json': v.conversation, 'manifest.json': v.manifest, 'memory-record.json': v.memory, 'message.json': v.message };
  const dir = join(specDir, 'examples');
  let failed = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const check = byName[basename(file)];
    if (!check) {
      console.warn(`! ${file}: no schema mapped, skipped`);
      continue;
    }
    if (check(JSON.parse(readFileSync(join(dir, file), 'utf8')))) console.log(`✓ ${file}`);
    else {
      failed++;
      console.error(`✗ ${file}`);
      for (const e of formatErrors(check.errors)) console.error(`  ${e}`);
    }
  }
  return failed ? 1 : 0;
}

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { output: { type: 'string', short: 'o' }, help: { type: 'boolean', short: 'h' } },
  });
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) {
    console.log(HELP);
    return 0;
  }
  switch (cmd) {
    case 'convert':
      convert(rest[0], rest[1], values.output ?? `${rest[0]}-backup.omp.zip`);
      return 0;
    case 'validate':
      return validate(rest[0]);
    case 'validate-examples':
      return validateExamples(rest[0] ?? 'spec');
    default:
      throw new Error(`Unknown command "${cmd}"\n\n${HELP}`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exitCode = 1;
}
