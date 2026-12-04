import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { verifyTree, type TreeIdentity } from './local-tree.js';
import type { WorkspaceStoreMountV1 } from './ports.js';
import { packageGroup, verifyWorkspaceStoreRebuildsV1 } from './view-plan.js';

const marker = '.workspace-store-view';
const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const packageName = /^(?:@[\w.-]+\/)?[\w][\w.-]*$/;
function contained(root: string, path: string): boolean {
  const offset = relative(root, path);
  return !!offset && offset !== '..' && !offset.startsWith('../') && !isAbsolute(offset);
}

function verifiedMount(mount: WorkspaceStoreMountV1, identity: TreeIdentity) {
  if (mount.kind !== 'local' || !mount.readOnly || basename(mount.path) !== 'node_modules') {
    throw new Error('A verified local workspace store mount is required');
  }
  const path = realpathSync(mount.path);
  return { path, receipt: verifyTree(dirname(path), identity) };
}

/** The lane owner serializes view operations and grants access only after attach succeeds. */
export function attachWorkspaceStoreViewV1(
  lane: string, mount: WorkspaceStoreMountV1, identity: TreeIdentity, requiredRebuilds: readonly string[],
  verifiedWorkspaceLocal: ReadonlySet<string> = new Set(),
): void {
  lane = realpathSync(lane);
  const { path, receipt } = verifiedMount(mount, identity);
  verifyWorkspaceStoreRebuildsV1(receipt.installScripts, requiredRebuilds);
  const target = join(lane, 'node_modules');
  if (entry(target)) throw new Error('Lane already has node_modules');
  for (const location of receipt.workspaceLocal ?? []) {
    const installed = resolve(lane, location);
    if (location.startsWith('node_modules/') || !verifiedWorkspaceLocal.has(location)
      || !entry(installed) || !contained(lane, realpathSync(installed))) {
      throw new Error(`Private npm install required for ${location}`);
    }
  }
  const local = new Set(receipt.workspaceClosure.map(pkg => packageGroup(pkg.path)));
  local.add('.bin');
  const stage = mkdtempSync(join(lane, '.workspace-store-stage-'));
  try {
    for (const item of receipt.files) {
      if (['.', marker, '.package-lock.json'].includes(item.path)) continue;
      const group = packageGroup(item.path);
      const destination = join(stage, item.path);
      const copy = local.has(group) || (/^@[^/]+$/.test(item.path) && item.kind === 'directory');
      if (item.kind === 'symlink' && !copy && local.has(packageGroup(join(dirname(item.path), item.target)))) {
        throw new Error(`Private npm install required for cross-package link ${item.path}`);
      }
      if (copy) {
        if (item.kind === 'directory') mkdirSync(destination);
        if (item.kind === 'symlink') symlinkSync(item.target, destination);
        if (item.kind === 'file') copyFileSync(join(path, item.path), destination);
      } else if (item.path === group) symlinkSync(join(path, item.path), destination);
    }
    for (const [name, target] of Object.entries(receipt.workspaceLinks ?? {})) {
      const workspace = realpathSync(resolve(lane, target));
      if (!packageName.test(name) || isAbsolute(target) || !contained(lane, workspace) || !entry(workspace)?.isDirectory()) {
        throw new Error(`Invalid lane workspace link: ${name}`);
      }
      const link = join(stage, name);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(relative(dirname(link), workspace), link);
      const { bin } = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8')) as {
        bin?: string | Record<string, string>;
      };
      for (const [command, executable] of Object.entries(typeof bin === 'string' ? { [basename(name)]: bin } : bin ?? {})) {
        if (command !== basename(command) || isAbsolute(executable) || !contained(workspace, resolve(workspace, executable))) {
          throw new Error(`Invalid workspace bin: ${command}`);
        }
        const bins = join(stage, '.bin');
        mkdirSync(bins, { recursive: true });
        symlinkSync(join('..', name, executable), join(bins, command));
      }
    }
    writeFileSync(join(stage, marker), path, { flag: 'wx' });
    renameSync(stage, target);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function copyPrivate(source: string, destination: string, shared: string): void {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) {
    const link = readlinkSync(source);
    if (link === shared) copyPrivate(shared, destination, '');
    else symlinkSync(link, destination);
  } else if (stat.isDirectory()) {
    mkdirSync(destination);
    for (const child of readdirSync(source)) copyPrivate(join(source, child), join(destination, child), shared && join(shared, child));
  } else if (stat.isFile()) {
    copyFileSync(source, destination);
    chmodSync(destination, (stat.mode & 0o777) | 0o200);
  } else throw new Error(`Unsupported lane dependency entry: ${source}`);
}

/** Call with all readers quiesced. The owner confirms actual detach and releases the broker lease. */
export function materializeWorkspaceStoreViewV1(lane: string, mount: WorkspaceStoreMountV1, identity: TreeIdentity): void {
  lane = realpathSync(lane);
  const { path } = verifiedMount(mount, identity);
  const target = join(lane, 'node_modules');
  const previous = join(lane, '.workspace-store-previous');
  const validate = (view: string) => {
    if (!entry(view)?.isDirectory() || !entry(join(view, marker))?.isFile() || readFileSync(join(view, marker), 'utf8') !== path) {
      throw new Error('Attached view does not match the leased mount');
    }
  };
  if (entry(previous)) {
    if (entry(target)?.isDirectory() && !entry(join(target, marker))) rmSync(previous, { recursive: true });
    else { validate(previous); renameSync(previous, target); }
  }
  if (entry(target)?.isDirectory() && !entry(join(target, marker))) return;
  validate(target);
  const stage = mkdtempSync(join(lane, '.workspace-store-stage-'));
  try {
    for (const child of readdirSync(target)) {
      if (child !== marker) copyPrivate(join(target, child), join(stage, child), join(path, child));
    }
    renameSync(target, previous);
    try { renameSync(stage, target); } catch (error) { renameSync(previous, target); throw error; }
    rmSync(previous, { recursive: true });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
