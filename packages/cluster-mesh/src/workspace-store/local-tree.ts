import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { WORKSPACE_STORE_VERSION, workspaceStoreLockHashV1, type WorkspaceStoreRecipeV1 } from './identity.js';
import type { WorkspaceStoreFileV1, WorkspaceStoreReceiptV1 } from './receipt.js';

export type TreeIdentity = Pick<WorkspaceStoreReceiptV1, 'scope' | 'storeKey' | 'treeGeneration'>;
export type StageIdentity = { name: string; id: string };
type BuildEvidence = Pick<WorkspaceStoreReceiptV1, 'tarballs' | 'installScripts' | 'workspaceClosure' | 'workspaceLinks' | 'workspaceLocal'>;
type Selection = Pick<WorkspaceStoreRecipeV1, 'workspaces' | 'includeWorkspaceRoot'>;

/** Run the supplied npm command in a disposable, recipe-verified builder, then export its dependency tree. */
export type LocalNpmBuilder = (destination: string, npmArgs: readonly string[]) => Promise<BuildEvidence>;

export function syncPath(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function directoryIdentity(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat?.isDirectory()) return `${stat.dev}:${stat.ino}`;
}

function inside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset !== '..' && !offset.startsWith('../') && !isAbsolute(offset);
}

export function mountPoints(): string[] {
  return readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line =>
    line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
}

function verifyNoMounts(tree: string): void {
  const path = join(realpathSync(dirname(tree)), basename(tree));
  if (mountPoints().some(mount => inside(path, mount))) throw new Error(`Mounted store entry in ${path}`);
}

function scan(root: string, seal: boolean, reuse = new Map<string, string>()): WorkspaceStoreFileV1[] {
  const owner = lstatSync(dirname(root), { bigint: true });
  const files: WorkspaceStoreFileV1[] = [];
  function visit(path: string, name: string): void {
    const entry = lstatSync(path, { bigint: true });
    if (entry.uid !== owner.uid || entry.dev !== owner.dev) throw new Error(`Foreign store entry: ${name}`);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(path);
      if (isAbsolute(target) || !inside(root, resolve(dirname(path), target)) || !inside(root, realpathSync(path))) {
        throw new Error(`Escaping dependency link: ${name}`);
      }
      files.push({ kind: 'symlink', path: name, target });
      return;
    }
    const directory = entry.isDirectory();
    if (!directory && !entry.isFile()) throw new Error(`Unsupported store entry: ${name}`);
    const mode = directory || (entry.mode & 0o111n) ? 0o555 : 0o444;
    if (!seal && Number(entry.mode & 0o7777n) !== mode) throw new Error(`Unsealed store entry: ${name}`);
    if (directory) {
      files.push({ kind: 'directory', path: name, mode });
      for (const child of readdirSync(path).sort()) visit(join(path, child), join(name, child));
    } else {
      if (seal && entry.nlink !== 1n) throw new Error(`Unverified hardlink: ${name}`);
      const sha256 = workspaceStoreLockHashV1(readFileSync(path));
      files.push({ kind: 'file', path: name, mode, sha256 });
      const source = reuse.get(`${mode}:${sha256}`);
      if (source) {
        const link = `${path}.link-${randomUUID()}`;
        try { linkSync(source, link); renameSync(link, path); return; } catch (error) {
          if (!['EMLINK', 'EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
    }
    if (seal) {
      chmodSync(path, mode);
      syncPath(path);
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error('Dependency root must be a directory');
  visit(root, '.');
  return files;
}

export function verifyTree(tree: string, identity: TreeIdentity): WorkspaceStoreReceiptV1 {
  verifyNoMounts(tree);
  const owner = lstatSync(dirname(tree));
  const root = lstatSync(tree);
  const receiptPath = join(tree, 'receipt.json');
  if (!root.isDirectory() || root.uid !== owner.uid || root.dev !== owner.dev || (root.mode & 0o7777) !== 0o555) {
    throw new Error('Unsealed generation');
  }
  const file = lstatSync(receiptPath);
  if (!file.isFile() || file.uid !== owner.uid || file.dev !== owner.dev || (file.mode & 0o7777) !== 0o444
    || readdirSync(tree).sort().join(',') !== 'node_modules,receipt.json') throw new Error('Invalid generation receipt');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as WorkspaceStoreReceiptV1;
  if (receipt.version !== WORKSPACE_STORE_VERSION || receipt.storeKey !== identity.storeKey
    || receipt.treeGeneration !== identity.treeGeneration || receipt.scope.tenant !== identity.scope.tenant
    || receipt.scope.repo !== identity.scope.repo || JSON.stringify(receipt.files) !== JSON.stringify(scan(join(tree, 'node_modules'), false))) {
    throw new Error('Invalid generation receipt or contents');
  }
  return receipt;
}

/** Caller holds the store writer lock and a durable pin on this generation. */
export async function publishTree(
  parent: string, identity: TreeIdentity, selection: Selection, build: LocalNpmBuilder, offline = false,
  siblings: readonly TreeIdentity[] = [], recordStage?: (stage: StageIdentity) => void,
): Promise<string> {
  const tree = join(parent, identity.treeGeneration);
  if (lstatSync(tree, { throwIfNoEntry: false })) {
    verifyTree(tree, identity);
    syncPath(parent);
    return tree;
  }
  const staging = join(parent, `.stage-${identity.treeGeneration}-${randomUUID()}`);
  const dependencies = join(staging, 'node_modules');
  mkdirSync(staging, { mode: 0o700 });
  if (recordStage) {
    syncPath(parent);
    recordStage({ name: basename(staging), id: directoryIdentity(staging)! });
  }
  mkdirSync(dependencies, { mode: 0o700 });
  const args = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (offline) args.push('--offline');
  if (selection.workspaces === 'all') args.push('--workspaces');
  else for (const workspace of selection.workspaces) args.push(`--workspace=${workspace}`);
  if (selection.includeWorkspaceRoot) args.push('--include-workspace-root');
  const evidence = await build(dependencies, args);
  verifyNoMounts(staging);
  const reuse = new Map<string, string>();
  for (const sibling of siblings) {
    const source = join(parent, sibling.treeGeneration);
    if (!lstatSync(source, { throwIfNoEntry: false })) continue;
    for (const entry of verifyTree(source, sibling).files) {
      if (entry.kind === 'file') reuse.set(`${entry.mode}:${entry.sha256}`, join(source, 'node_modules', entry.path));
    }
  }
  const files = scan(dependencies, true, reuse);
  const path = join(staging, 'receipt.json');
  writeFileSync(path, JSON.stringify({ ...evidence, ...identity, version: WORKSPACE_STORE_VERSION, files }), { mode: 0o444, flag: 'wx' });
  syncPath(path);
  chmodSync(staging, 0o555);
  syncPath(staging);
  verifyTree(staging, identity);
  try {
    renameSync(staging, tree);
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  syncPath(parent);
  verifyTree(tree, identity);
  return tree;
}
