import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { workspaceStoreLockHashV1 as digest } from './identity.js';
import { syncPath, verifyTree, type TreeIdentity } from './local-tree.js';
import type { WorkspaceStoreFileV1 } from './receipt.js';
export type LocalTree = TreeIdentity & { purge?: { entries: WorkspaceStoreFileV1[]; bytes: number } };
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function walk(path: string, remove: boolean, expected?: Map<string, WorkspaceStoreFileV1>): number {
  const parent = realpathSync(dirname(path)), owner = lstatSync(parent);
  const mounts = new Set(readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(line =>
    line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))));
  const inodes = new Map<number, { bytes: number; links: number; entries: number }>();
  function visit(entry: string, name: string): void {
    const stat = lstatSync(entry);
    if (stat.uid !== owner.uid || stat.dev !== owner.dev || mounts.has(join(parent, basename(path), name))) {
      throw new Error(`Foreign or mounted store entry: ${name}`);
    }
    const saved = expected?.get(name), mode = stat.mode & 0o7777;
    const matches = saved?.kind === 'directory' ? stat.isDirectory() && [saved.mode, saved.mode | 0o700].includes(mode)
      : saved?.kind === 'symlink' ? stat.isSymbolicLink() && readlinkSync(entry) === saved.target
      : saved?.kind === 'file' && stat.isFile() && mode === saved.mode && digest(readFileSync(entry)) === saved.sha256;
    if ((expected && !matches) || !(stat.isDirectory() || stat.isFile() || stat.isSymbolicLink())) {
      throw new Error(`Unexpected store entry: ${name}`);
    }
    const inode = inodes.get(stat.ino) ?? { bytes: stat.blocks * 512, links: stat.isDirectory() ? 1 : stat.nlink, entries: 0 };
    inode.entries++;
    inodes.set(stat.ino, inode);
    if (stat.isDirectory()) {
      const fd = openSync(entry, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        if (remove) fchmodSync(fd, mode | 0o700);
        const directory = `/proc/self/fd/${fd}`;
        for (const child of readdirSync(directory).sort()) visit(join(directory, child), join(name, child));
        if (remove) fsyncSync(fd);
      } finally { closeSync(fd); }
      if (remove) rmdirSync(entry);
    } else if (remove) unlinkSync(entry);
  }
  visit(path, '.');
  return [...inodes.values()].reduce((bytes, item) => bytes + (item.links === item.entries ? item.bytes : 0), 0);
}
export function collectTree(parent: string, tree: LocalTree, budget: number, dry: boolean, journal: () => void): number | null {
  if (!/^[\w-]+$/.test(tree.treeGeneration)) throw new Error('Invalid store generation name');
  const path = join(parent, tree.treeGeneration), trash = join(parent, `.trash-${tree.treeGeneration}`);
  if (exists(trash) && (!tree.purge || exists(path))) throw new Error('Conflicting store tombstone');
  const stages = readdirSync(parent).filter(name => name.startsWith(`.stage-${tree.treeGeneration}-`)).map(name => join(parent, name));
  const stageBytes = stages.reduce((bytes, stage) => bytes + walk(stage, false), 0);
  if (stageBytes > budget) return null;
  if (!dry) for (const stage of stages) { walk(stage, true); syncPath(parent); }
  if (!tree.purge && !exists(path)) return stageBytes;
  const entries: WorkspaceStoreFileV1[] = tree.purge?.entries ?? [
    ...verifyTree(path, tree).files.map(entry => ({ ...entry, path: join('node_modules', entry.path) })),
    { kind: 'directory', path: '.', mode: 0o555 },
    { kind: 'file', path: 'receipt.json', mode: 0o444, sha256: digest(readFileSync(join(path, 'receipt.json'))) },
  ];
  const manifest = new Map(entries.map(entry => [entry.path, entry]));
  const source = exists(trash) ? trash : path, remaining = exists(source) ? walk(source, false, manifest) : 0;
  if (stageBytes + remaining > budget) return null;
  if (dry) return stageBytes + remaining;
  if (!tree.purge) { tree.purge = { entries, bytes: remaining }; journal(); }
  if (source === path && exists(path)) { renameSync(path, trash); syncPath(parent); }
  if (exists(trash)) walk(trash, true, manifest);
  syncPath(parent);
  return stageBytes + tree.purge.bytes;
}
