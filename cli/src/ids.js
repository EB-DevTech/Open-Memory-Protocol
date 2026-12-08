import { createHash } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Deterministic UUID (v4 layout) derived from a seed string, so converting the
 * same export twice yields the same ids.
 */
export function uuidFromSeed(seed) {
  const b = createHash('sha256').update(String(seed)).digest();
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Keep a source id when it is already a UUID, otherwise derive one. */
export function toUuid(sourceId, namespace) {
  if (isUuid(sourceId)) return sourceId.toLowerCase();
  return uuidFromSeed(`${namespace}:${sourceId}`);
}
