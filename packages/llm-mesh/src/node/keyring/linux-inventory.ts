import { constants, openSync, closeSync, fstatSync, lstatSync, readSync, opendirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
type Directory = { identity: string; empty(): boolean; read(name: string, max?: number): Buffer | null };
export function inspect<T>(operator: 'local', store: string | null, visit: (dir: Directory) => T) {
  if (process.platform !== 'linux') throw 'unsupported_platform';
  const uid = BigInt(process.getuid?.() ?? 0);
  if (operator !== 'local' || !uid || Number(uid) !== process.geteuid?.()) throw 'denied';
  const path = store === null ? homedir() + '/.sentropic' : store, parts = path.slice(1).split('/');
  if (path === '/' || resolve(path) !== path) throw 'store_unreadable';
  function pin<R>(name: string, directory: boolean, use: (fd: number, id: string, size: number) => R): R | null {
    const before = entry(name);
    if (!before) return null;
    const { dev, ino, size, uid: owner, mode, nlink, ctimeNs } = before;
    if (directory ? (owner !== 0n && owner !== uid) || (mode & 0o022n)
      || (store && !parts.length && (owner !== uid || mode !== 0o40700n))
      : owner !== uid || mode !== 0o100600n || nlink !== 1n) throw 'store_unreadable';
    const fd = openSync(name, constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : constants.O_NONBLOCK));
    const check = (s: ReturnType<typeof entry>) => {
      if (s?.dev !== dev || s.ino !== ino || s.size !== size || s.ctimeNs !== ctimeNs) throw 'revision_changed';
    };
    try {
      check(fstatSync(fd, { bigint: true }));
      if (directory) check(entry(`/proc/self/fd/${fd}/.`));
      try { return use(fd, `${dev}:${ino}`, Number(size)); }
      finally { check(fstatSync(fd, { bigint: true })); check(entry(name)); }
    } finally { closeSync(fd); }
  }
  const walk = (name: string): T | null => pin(name, true, (fd, identity) => {
    const root = `/proc/self/fd/${fd}`;
    if (parts.length) return walk(root + '/' + parts.shift());
    return visit({ identity, empty() {
      const dir = opendirSync(root);
      try { return !dir.readSync(); } finally { dir.closeSync(); }
    }, read: (leaf, max = 1048576) => pin(root + '/' + leaf, false, (file, _, size) => {
      if (size > max) throw 'store_unreadable';
      const bytes = new Uint8Array(size);
      if (readSync(file, bytes) !== size) throw 'revision_changed';
      return Buffer.from(bytes);
    }) });
  });
  return walk('/');
}

export function readLocalSourceHintsV1(operator: 'local') {
  try {
    const data = inspect(operator, null, d => d.read('llm-mesh-sources.v1.json', 65536));
    try { return data && { document: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)) as unknown }; }
    catch { return 'manifest_invalid'; }
  } catch (e) { return e === 'unsupported_platform' || e === 'denied' ? e : 'manifest_untrusted'; }
}
