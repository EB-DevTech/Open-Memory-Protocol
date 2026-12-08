import { createHash } from 'node:crypto';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';

export const OMP_VERSION = '2.0';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Archive checksum: SHA-256 over every entry except manifest.json, taken in
 * byte-order of path, as the lines "<path>\n<sha256-of-entry>\n".
 * The spec requires a checksum but does not define its input; this is the
 * definition proposed for §8.4.
 */
export function computeChecksum(entries) {
  const h = createHash('sha256');
  const paths = Object.keys(entries)
    .filter((p) => p !== 'manifest.json' && !p.endsWith('/'))
    .sort((a, b) => (Buffer.from(a) < Buffer.from(b) ? -1 : Buffer.from(a) > Buffer.from(b) ? 1 : 0));
  for (const p of paths) h.update(`${p}\n${sha256(entries[p])}\n`);
  return `sha256:${h.digest('hex')}`;
}

function dateRange(conversations) {
  let earliest;
  let latest;
  for (const c of conversations) {
    if (!earliest || c.created_at < earliest) earliest = c.created_at;
    if (!latest || c.updated_at > latest) latest = c.updated_at;
  }
  return earliest ? { earliest, latest } : undefined;
}

/** Build an .omp.zip from conversation and memory objects. Returns bytes and manifest. */
export function buildArchive({ conversations, memories = [], sourcePlatform, exportTimestamp }) {
  const entries = {};
  for (const c of conversations) entries[`conversations/${c.id}.json`] = strToU8(JSON.stringify(c, null, 2));
  for (const m of memories) entries[`memories/${m.id}.json`] = strToU8(JSON.stringify(m, null, 2));

  const platforms = [...new Set([...conversations, ...memories].map((x) => x.platform).filter(Boolean))].sort();
  const manifest = {
    omp_version: OMP_VERSION,
    export_timestamp: exportTimestamp ?? new Date().toISOString(),
    source_platform: sourcePlatform ?? (platforms.length === 1 ? platforms[0] : 'multi-platform'),
    counts: {
      conversations: conversations.length,
      messages: conversations.reduce((n, c) => n + c.messages.length, 0),
      memories: memories.length,
      attachments: 0,
    },
    date_range: dateRange(conversations),
    platforms_included: platforms,
    checksum: computeChecksum(entries),
  };
  if (!manifest.date_range) delete manifest.date_range;
  entries['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));
  return { bytes: zipSync(entries, { level: 6 }), manifest };
}

export function readArchive(bytes) {
  const entries = unzipSync(bytes);
  const json = (p) => JSON.parse(strFromU8(entries[p]));
  return { entries, json };
}
