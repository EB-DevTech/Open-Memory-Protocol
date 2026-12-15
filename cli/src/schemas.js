import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

const here = dirname(fileURLToPath(import.meta.url));

// Published package: cli/schemas (copied on prepack). In the repo: ../spec/schemas.
const CANDIDATES = [join(here, '..', 'schemas'), join(here, '..', '..', 'spec', 'schemas')];

export function schemaDir() {
  const dir = CANDIDATES.find((d) => existsSync(join(d, 'message.schema.json')));
  if (!dir) throw new Error('OMP JSON schemas not found');
  return dir;
}

let cached;

export function getValidators() {
  if (cached) return cached;
  const dir = schemaDir();
  const load = (name) => JSON.parse(readFileSync(join(dir, `${name}.schema.json`), 'utf8'));
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const schemas = {};
  for (const name of ['message', 'conversation', 'memory-record', 'manifest']) {
    schemas[name] = load(name);
    ajv.addSchema(schemas[name]);
  }
  cached = {
    message: ajv.getSchema(schemas.message.$id),
    conversation: ajv.getSchema(schemas.conversation.$id),
    memory: ajv.getSchema(schemas['memory-record'].$id),
    manifest: ajv.getSchema(schemas.manifest.$id),
  };
  return cached;
}

export function formatErrors(errors = []) {
  return errors.map((e) => `${e.instancePath || '/'} ${e.message}`);
}
