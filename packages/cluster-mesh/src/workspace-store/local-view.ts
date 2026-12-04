import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { directoryIdentity, syncPath, verifyTree, type TreeIdentity } from './local-tree.js';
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

/** The caller holds the view lock from creation through disposal. */
function createViewStage(lane: string) {
  const path = mkdtempSync(join(lane, '.workspace-store-stage-'));
  // Keep the inode pinned until cleanup so a replacement cannot reuse its identity.
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  return {
    path,
    close(remove: boolean) {
      try {
        if (!remove) return;
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (!current?.isDirectory()) return;
        const created = fstatSync(fd, { bigint: true });
        if (current.dev === created.dev && current.ino === created.ino) rmSync(path, { recursive: true });
      } finally {
        closeSync(fd);
      }
    },
  };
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
  const staging = createViewStage(lane);
  const stage = staging.path;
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
    staging.close(true);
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
    syncPath(destination);
  } else if (stat.isFile()) {
    copyFileSync(source, destination);
    chmodSync(destination, (stat.mode & 0o777) | 0o200);
    syncPath(destination);
  } else throw new Error(`Unsupported lane dependency entry: ${source}`);
}

/** Call with all readers quiesced. The owner confirms actual detach and releases the broker lease. */
export function materializeWorkspaceStoreViewV1(lane: string, mount: WorkspaceStoreMountV1, identity: TreeIdentity): void {
  lane = realpathSync(lane);
  const { path } = verifiedMount(mount, identity);
  const target = join(lane, 'node_modules');
  const previous = join(lane, '.workspace-store-previous');
  const journal = join(lane, '.workspace-store-switch');
  const validate = (view: string) => {
    const id = directoryIdentity(view);
    if (!id || !entry(join(view, marker))?.isFile() || readFileSync(join(view, marker), 'utf8') !== path) {
      throw new Error('Attached view does not match the leased mount');
    }
    return id;
  };
  const readSwitch = () => {
    if (!entry(journal)?.isFile()) throw new Error('Invalid workspace store switch journal');
    const saved = JSON.parse(readFileSync(journal, 'utf8')) as {
      path: string; stageName: string; attached: string; privateId: string; completed?: true;
    };
    if (typeof saved.path !== 'string' || !/^\.workspace-store-stage-[a-zA-Z0-9]+$/.test(saved.stageName)
      || !/^\d+:\d+$/.test(saved.attached) || !/^\d+:\d+$/.test(saved.privateId)
      || saved.attached === saved.privateId) throw new Error('Invalid workspace store switch journal');
    return saved;
  };
  let saved = entry(journal) && readSwitch();
  if (saved?.completed === true) {
    if (saved.path === path && directoryIdentity(target) === saved.privateId && !entry(join(target, marker))) {
      syncPath(lane);
      return;
    }
    // A verified new attachment can start a new transaction in the same lane.
    validate(target);
    unlinkSync(journal);
    syncPath(lane);
    saved = undefined;
  }
  if (!saved) {
    if (entry(previous)) throw new Error('Unowned workspace store backup');
    const attached = validate(target);
    const staging = createViewStage(lane);
    const stage = staging.path;
    const pending = `${stage}.json`;
    let journaled = false;
    try {
      for (const child of readdirSync(target)) {
        if (child !== marker) copyPrivate(join(target, child), join(stage, child), join(path, child));
      }
      syncPath(stage);
      writeFileSync(pending, JSON.stringify({
        path, attached, privateId: directoryIdentity(stage), stageName: basename(stage),
      }), { flag: 'wx', mode: 0o600 });
      try {
        syncPath(pending);
        linkSync(pending, journal);
        journaled = true;
      } finally { unlinkSync(pending); }
    } finally {
      staging.close(!journaled);
    }
    saved = readSwitch();
  }
  if (saved.path !== path) throw new Error('Invalid workspace store switch journal');
  const stage = join(lane, saved.stageName);
  if (entry(previous) && directoryIdentity(previous) !== saved.attached) throw new Error('Unowned workspace store backup');
  syncPath(lane);
  if (directoryIdentity(target) !== saved.privateId) {
    if (directoryIdentity(stage) !== saved.privateId || entry(join(stage, marker))) throw new Error('Missing private workspace store stage');
    if (entry(previous)) {
      if (entry(target) || validate(previous) !== saved.attached) throw new Error('Conflicting workspace store switch');
    } else {
      if (validate(target) !== saved.attached) throw new Error('Conflicting workspace store switch');
      renameSync(target, previous);
      syncPath(lane);
    }
    renameSync(stage, target);
  } else if (entry(stage) || entry(join(target, marker))) throw new Error('Conflicting private workspace store view');
  syncPath(lane);
  const retired = `${stage}.previous`;
  if (entry(previous)) {
    if (entry(retired) || validate(previous) !== saved.attached) throw new Error('Unowned workspace store backup');
    renameSync(previous, retired);
    syncPath(lane);
  }
  const hasBackup = !!entry(retired);
  if (hasBackup) {
    if (directoryIdentity(retired) !== saved.attached) throw new Error('Unowned workspace store backup');
    for (const child of readdirSync(retired)) rmSync(join(retired, child), { recursive: true });
    syncPath(retired);
  }
  // Keep the backup inode allocated until replay has durably lost deletion authority.
  const completed = `${journal}-${randomUUID()}`;
  writeFileSync(completed, JSON.stringify({ ...saved, completed: true }), { flag: 'wx', mode: 0o600 });
  syncPath(completed);
  renameSync(completed, journal);
  syncPath(lane);
  if (hasBackup) {
    rmdirSync(retired);
    syncPath(lane);
  }
}
