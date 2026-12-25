import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

function privateDirectory(path: string, uid: number): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && st.uid === uid && (st.mode & 0o7777) === 0o700 && realpathSync(path) === path;
  } catch {
    return false;
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const runtimeMarker = (base: string) => JSON.stringify({ runtime: hash(base) });
const markerLength = runtimeMarker('').length;

// Recognize a migration even if XDG_RUNTIME_DIR is now missing or different.
function readMarker(disk: string, compatibilityMarker?: string) {
  const slot = lstatSync(disk, { bigint: true, throwIfNoEntry: false });
  if (!slot?.isFile() || slot.size !== BigInt(compatibilityMarker?.length ?? markerLength)) return;
  const marker = readFileSync(disk, 'utf8');
  if (compatibilityMarker !== undefined ? marker !== compatibilityMarker : !/^\{"runtime":"[0-9a-f]{64}"\}$/.test(marker)) return;
  return { marker, slot };
}

function publishMarker(disk: string, marker: string) {
  mkdirSync(dirname(disk), { recursive: true, mode: 0o700 });
  const tmp = disk + '.' + randomUUID();
  try {
    writeFileSync(tmp, marker, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, disk);
    const fd = openSync(dirname(disk), 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } finally { rmSync(tmp, { force: true }); }
  return lstatSync(disk, { bigint: true });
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
  try {
    const current = readMarker(disk, compatibilityMarker);
    const raw = env.XDG_RUNTIME_DIR;
    const base = raw && isAbsolute(raw) ? resolve(raw) : undefined;
    const uid = process.geteuid?.();
    if (!base || uid === undefined || !privateDirectory(base, uid)) {
      if (current && access === 'write') throw new Error('runtime-base-unavailable');
      return disk;
    }
    const marker = compatibilityMarker ?? runtimeMarker(base);
    if (access === 'read' && current?.marker !== marker) return disk;
    const slot = current?.marker === marker ? current.slot : publishMarker(disk, marker);
    const id = hash([resolve(disk), slot.dev, slot.ino, slot.ctimeNs].join('/'));
    const dir = join(base, 'sentropic-' + id);
    if (access === 'write' && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (!privateDirectory(dir, uid)) throw new Error('runtime-directory-unsafe');
    const path = join(dir, basename(disk));
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.uid !== uid || (file.mode & 0o7777) !== 0o600 || file.nlink !== 1)) {
      throw new Error('runtime-file-unsafe');
    }
    return path;
  } catch (error) {
    // A reader can parse the non-granting marker. A writer must never replace
    // it with a legacy record on validation failure.
    if (access === 'write') throw error;
    return disk;
  }
}

export function clearBootRecord(disk: string, env?: Readonly<Record<string, string | undefined>>): boolean {
  try {
    const path = bootRecordPath(disk, 'read', env);
    if (path !== disk) {
      try {
        rmSync(path, { force: true });
        return true;
      } catch {
        // A runtime slot we cannot remove needs the same fence as an unsafe one.
      }
    }
    const current = readMarker(disk);
    if (current) {
      // Rotate the slot so restoring permissions cannot uncover an old grant.
      publishMarker(disk, current.marker);
    } else if (path === disk) rmSync(disk, { force: true });
    else return false;
    return true;
  } catch {
    // Never interrupt a stop or teardown. A failed marker read or replacement
    // must leave the disk guard in place.
    // Keep tearing down the other grants, but do not confirm this one.
    return false;
  }
}
