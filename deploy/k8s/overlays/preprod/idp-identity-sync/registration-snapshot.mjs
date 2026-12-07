// Deterministic per-run registration snapshot (design §4.3, client-map cut):
// the collector writes the aggregated files plus a strict SHA256SUMS manifest
// into the memory emptyDir; SHA256SUMS is written last so the completed
// snapshot is only published after validation succeeded. The snapshot carries
// no cleartext credentials and no raw API responses — counts, ownership and
// per-source digests only.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLIENT_MAP_HEADER } from './registration-validation.mjs';

export const SNAPSHOT_FILES = ['client-map.csv', 'source-snapshot.json'];
export const sha256Hex = data => createHash('sha256').update(data).digest('hex');

export const serializeClientMap = rows =>
  CLIENT_MAP_HEADER + '\n' + rows.map(row => `${row.prod},${row.preprod}\n`).join('');

export const sourceSnapshotJson = (sources, rowCount) => JSON.stringify({
  registration_sources: sources.length,
  client_map_rows: rowCount,
  sources: sources.map(s => ({ name: s.name, owner: s.owner, resourceVersion: s.resourceVersion, rows: s.rows.length, sha256: s.sha256 })),
}) + '\n';

export function writeSnapshot(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const name of SNAPSHOT_FILES) writeFileSync(join(dir, name), files[name]);
  const sums = SNAPSHOT_FILES.map(name => `${sha256Hex(files[name])}  ${name}\n`).join('');
  writeFileSync(join(dir, 'SHA256SUMS'), sums);
  return sums;
}
