#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, basename } from 'node:path';
import { parseArgs } from 'node:util';
import { readChatGPTExport } from '../src/input.js';
import { convertExport } from '../src/connectors/chatgpt.js';
import { buildArchive } from '../src/archive.js';
import { validateArchive } from '../src/validate.js';
import { getValidators, formatErrors } from '../src/schemas.js';
import { encryptArchive, decryptArchive, generateKeyPair, isEncrypted, describeEncrypted } from '../src/encrypt.js';

const HELP = `omp — Open Memory Protocol CLI

Usage:
  omp convert chatgpt <export.zip | conversations.json> [-o out.omp.zip]
  omp validate <archive.omp.zip>
  omp keygen -o <name>                     Writes <name>.pub and <name>.key
  omp encrypt <archive.omp.zip> [-o out] [-r key.pub ...] [-p]
  omp decrypt <archive.omp.zip.enc> [-o out] [-i key.key]
  omp validate-examples <spec-dir>

Options:
  -o, --output      Output path
  -r, --recipient   Public key to encrypt to (repeatable). Post-quantum hybrid: ML-KEM-768 + X25519
  -p, --password    Encrypt with a password (the default when no recipient is given)
  -i, --identity    Secret key to decrypt with
  -h, --help        Show this help

The password is read from the terminal, or from the OMP_PASSWORD environment variable.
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
  const bytes = readFileSync(path);
  if (isEncrypted(bytes)) throw new Error('This archive is encrypted. Run "omp decrypt" first, then validate the result.');
  const r = validateArchive(bytes);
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

/** Read a line from the terminal without echoing it. */
function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) return reject(new Error('No terminal to read a password from. Set OMP_PASSWORD instead.'));
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    process.stderr.write(question);
    rl._writeToOutput = () => {};
    rl.question('', (answer) => {
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
  });
}

async function readPassword({ confirm }) {
  if (process.env.OMP_PASSWORD) return process.env.OMP_PASSWORD;
  const first = await promptHidden('Password: ');
  if (!first) throw new Error('Password must not be empty');
  if (confirm && (await promptHidden('Repeat password: ')) !== first) throw new Error('Passwords do not match');
  return first;
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function keygen(name) {
  if (!name) throw new Error('Missing key name. Use: omp keygen -o <name>');
  const { publicKey, secretKey } = generateKeyPair();
  // "wx" refuses to overwrite an existing key.
  writeFileSync(`${name}.key`, `${JSON.stringify(secretKey, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  writeFileSync(`${name}.pub`, `${JSON.stringify(publicKey, null, 2)}\n`, { flag: 'wx' });
  console.log(`✓ Wrote ${name}.pub (share this) and ${name}.key (keep this secret and backed up)`);
  console.log(`  Key id ${publicKey.key_id}, ML-KEM-768 + X25519`);
}

async function encrypt(input, values) {
  if (!input) throw new Error('Missing archive path');
  const plaintext = readFileSync(input);
  if (isEncrypted(plaintext)) throw new Error('This archive is already encrypted');
  const recipients = (values.recipient ?? []).map(readJson);
  const usePassword = values.password || recipients.length === 0;
  const password = usePassword ? await readPassword({ confirm: true }) : undefined;
  const output = values.output ?? `${input}.enc`;
  writeFileSync(output, encryptArchive(plaintext, { password, recipients }));
  const how = [password && 'a password', recipients.length && `${recipients.length} post-quantum key${recipients.length > 1 ? 's' : ''}`].filter(Boolean).join(' and ');
  console.log(`✓ Wrote ${output}, encrypted with AES-256-GCM for ${how}`);
}

async function decrypt(input, values) {
  if (!input) throw new Error('Missing archive path');
  const bytes = readFileSync(input);
  if (!isEncrypted(bytes)) throw new Error('This file is not an OMP encrypted archive');
  const identity = values.identity ? readJson(values.identity) : undefined;
  if (!identity && !describeEncrypted(bytes).some((r) => r.type === 'password'))
    throw new Error('This archive is encrypted to a key. Pass your secret key with -i');
  const password = identity ? undefined : await readPassword({ confirm: false });
  const output = values.output ?? (input.endsWith('.enc') ? input.slice(0, -4) : `${input}.decrypted`);
  writeFileSync(output, decryptArchive(bytes, { password, identity }), { flag: values.output ? 'w' : 'wx' });
  console.log(`✓ Wrote ${output}`);
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      recipient: { type: 'string', short: 'r', multiple: true },
      identity: { type: 'string', short: 'i' },
      password: { type: 'boolean', short: 'p' },
      help: { type: 'boolean', short: 'h' },
    },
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
    case 'keygen':
      keygen(values.output ?? rest[0]);
      return 0;
    case 'encrypt':
      await encrypt(rest[0], values);
      return 0;
    case 'decrypt':
      await decrypt(rest[0], values);
      return 0;
    case 'validate-examples':
      return validateExamples(rest[0] ?? 'spec');
    default:
      throw new Error(`Unknown command "${cmd}"\n\n${HELP}`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`Error: ${e.code === 'EEXIST' ? `${e.path} already exists` : e.message}`);
  process.exitCode = 1;
}
