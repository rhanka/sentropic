import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { workspaceStoreLockHashV1 as digest } from './identity.js';
import { directoryIdentity, mountPoints, syncPath, verifyTree, type StageIdentity, type TreeIdentity } from './local-tree.js';
import type { WorkspaceStoreFileV1 } from './receipt.js';
export type LocalTree = TreeIdentity & { stage?: StageIdentity; purge?: { entries: WorkspaceStoreFileV1[]; bytes: number } };
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
type Allocations = Map<number, { bytes: number; links: number; entries: number }>;

function walk(path: string, remove: boolean, expected?: Map<string, WorkspaceStoreFileV1>, inodes: Allocations = new Map()): void {
  const parent = realpathSync(dirname(path)), owner = lstatSync(parent);
  const mounts = new Set(mountPoints());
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
}
export function collectTree(parent: string, tree: LocalTree, budget: number, dry: boolean, journal: () => void): number | null {
  if (!/^[\w-]+$/.test(tree.treeGeneration)) throw new Error('Invalid store generation name');
  const path = join(parent, tree.treeGeneration), trash = join(parent, `.trash-${tree.treeGeneration}`);
  if (exists(trash) && (!tree.purge || exists(path))) throw new Error('Conflicting store tombstone');
  if (tree.stage && !new RegExp(`^\\.stage-${tree.treeGeneration}-[\\w-]+$`).test(tree.stage.name)) {
    throw new Error('Invalid store stage name');
  }
  const stage = tree.stage && join(parent, tree.stage.name), stageTrash = join(parent, `.trash-stage-${tree.treeGeneration}`);
  if (exists(stageTrash) && (!tree.purge || !stage || exists(stage))) throw new Error('Conflicting stage tombstone');
  const abandoned = exists(stageTrash) ? stageTrash : stage;
  if (abandoned && exists(abandoned) && directoryIdentity(abandoned) !== tree.stage?.id) throw new Error('Unowned store stage');
  const entries: WorkspaceStoreFileV1[] = tree.purge?.entries ?? (exists(path) ? [
    ...verifyTree(path, tree).files.map(entry => ({ ...entry, path: join('node_modules', entry.path) })),
    { kind: 'directory', path: '.', mode: 0o555 },
    { kind: 'file', path: 'receipt.json', mode: 0o444, sha256: digest(readFileSync(join(path, 'receipt.json'))) },
  ] : []);
  const manifest = new Map(entries.map(entry => [entry.path, entry]));
  const source = exists(trash) ? trash : path, inodes: Allocations = new Map();
  if (abandoned && exists(abandoned)) walk(abandoned, false, undefined, inodes);
  if (exists(source)) walk(source, false, manifest, inodes);
  const remaining = [...inodes.values()].reduce((bytes, item) => bytes + (item.links === item.entries ? item.bytes : 0), 0);
  const bytes = tree.purge?.bytes ?? remaining;
  if (!(Math.max(bytes, remaining) <= budget)) return null;
  if (dry) return bytes;
  if (!tree.purge) { tree.purge = { entries, bytes }; journal(); }
  if (stage && abandoned === stage && exists(stage)) renameSync(stage, stageTrash);
  if (source === path && exists(path)) renameSync(path, trash);
  syncPath(parent);
  if (exists(stageTrash)) walk(stageTrash, true);
  if (exists(trash)) walk(trash, true, manifest);
  syncPath(parent);
  return bytes;
}
