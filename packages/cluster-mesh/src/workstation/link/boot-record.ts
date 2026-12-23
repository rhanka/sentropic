import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

function privateDirectory(path: string, uid: number): boolean {
  const st = lstatSync(path);
  return st.isDirectory() && st.uid === uid && (st.mode & 0o7777) === 0o700 && realpathSync(path) === path;
}

// Publish a marker granting no access before switching stores. An old writer
// replacing or deleting it takes precedence, even if the runtime copy survives.
// Bind each runtime slot to that particular marker, never just to a filename.
export function bootRecordPath(
  disk: string,
  access: 'read' | 'write',
  env: Readonly<Record<string, string | undefined>> = process.env,
  compatibilityMarker?: string,
): string {
  const raw = env.XDG_RUNTIME_DIR;
  const uid = process.geteuid?.();
  if (!raw || !isAbsolute(raw) || uid === undefined) return disk;
  try {
    const base = resolve(raw);
    if (!privateDirectory(base, uid)) return disk;
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const marker = compatibilityMarker ?? JSON.stringify({ runtime: hash(base) });
    let slot = lstatSync(disk, { bigint: true, throwIfNoEntry: false });
    if (!slot?.isFile() || slot.size !== BigInt(marker.length) || readFileSync(disk, 'utf8') !== marker) {
      if (access === 'read') return disk;
      mkdirSync(dirname(disk), { recursive: true, mode: 0o700 });
      const tmp = disk + '.' + randomUUID();
      try {
        writeFileSync(tmp, marker, { mode: 0o600, flag: 'wx', flush: true });
        renameSync(tmp, disk);
        const fd = openSync(dirname(disk), 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      } finally { rmSync(tmp, { force: true }); }
      slot = lstatSync(disk, { bigint: true });
    }
    const id = hash([resolve(disk), slot.dev, slot.ino, slot.ctimeNs].join('/'));
    const dir = join(base, 'sentropic-' + id);
    if (access === 'write' && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (!privateDirectory(dir, uid)) return disk;
    const path = join(dir, basename(disk));
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.uid !== uid || (file.mode & 0o777) !== 0o600 || file.nlink !== 1)) return disk;
    return path;
  } catch {
    // An unavailable runtime leaves either a complete legacy record or a
    // marker that the legacy parser rejects. Never repair someone else's path.
    return disk;
  }
}
