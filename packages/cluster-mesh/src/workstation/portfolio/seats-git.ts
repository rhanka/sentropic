import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import {
  readTrustMachineId, resolveLocalRepoBindingAsync, safeRealpath,
} from '../local/h2a/runtime/onboarding-core.js';

const CACHE_SIZE = 512;
const PARALLEL_GIT = 12;

function stampOf(path: string): string | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info && [info.dev, info.ino, info.ctimeNs].join(':');
}

function smallFile(path: string): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() && info.size <= 4096 ? readFileSync(path, 'utf8').trim() : undefined;
}

function gitStamp(folder: string): string | undefined {
  let root = folder;
  for (;;) {
    const markerPath = join(root, '.git');
    const marker = lstatSync(markerPath, { throwIfNoEntry: false });
    if (marker) {
      let git = markerPath;
      let common = git;
      if (marker.isFile()) {
        const pointer = /^gitdir: (.+)$/.exec(smallFile(markerPath) ?? '')?.[1];
        if (!pointer) return;
        git = resolvePath(root, pointer);
        const shared = smallFile(join(git, 'commondir'));
        const backlink = smallFile(join(git, 'gitdir'));
        if (!shared || !backlink || resolvePath(git, backlink) !== markerPath) return;
        common = resolvePath(git, shared);
        // Cache ordinary linked worktrees only, with both directions of the binding intact.
        if (dirname(git) !== join(common, 'worktrees') || !common.endsWith('/.git') ||
            safeRealpath(git) !== git || !lstatSync(common, { throwIfNoEntry: false })?.isDirectory()) return;
      } else if (!marker.isDirectory()) return;
      const head = smallFile(join(git, 'HEAD'));
      if (!head) return;
      const ref = /^ref: (refs\/[\w./-]+)$/.exec(head)?.[1];
      if (ref?.split('/').some(part => part === '.' || part === '..' || !part)) return;
      if (head.startsWith('ref:') && !ref) return;
      const sharedFiles = ['packed-refs', 'shallow', 'info/grafts', 'config', 'refs/replace', 'reftable', ...(ref ? [ref] : [])];
      return JSON.stringify([markerPath, git, common, head,
        ...[markerPath, git, common, join(git, 'commondir'), join(git, 'gitdir'), join(git, 'config.worktree')].map(stampOf),
        ...sharedFiles.map(file => stampOf(join(common, file)))]);
    }
    const parent = dirname(root);
    if (parent === root) return;
    root = parent;
  }
}

export function seatBindings(resolve = resolveLocalRepoBindingAsync) {
  const machine = readTrustMachineId() ?? '';
  return cachedGitBindings((folder, signal) => resolve(folder, machine, signal));
}

export function cachedGitBindings<Binding>(resolve: (folder: string, signal: AbortSignal) => Promise<Binding | undefined>) {
  const bindings = new Map<string, { stamp: string; binding: Binding }>();
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (path: string, signal: AbortSignal) => {
    const folder = safeRealpath(path);
    if (!folder) return;
    const stamp = gitStamp(folder);
    if (stamp === undefined) bindings.delete(folder);
    const cached = bindings.get(folder);
    bindings.delete(folder);
    if (cached && cached.stamp === stamp) {
      bindings.set(folder, cached);
      return cached.binding;
    }
    if (active >= PARALLEL_GIT) await new Promise<void>(wake => waiting.push(wake));
    else active++;
    try {
      signal.throwIfAborted();
      const binding = await resolve(folder, signal);
      if (stamp !== gitStamp(folder)) return;
      if (binding && stamp !== undefined) {
        if (bindings.size >= CACHE_SIZE) bindings.delete(bindings.keys().next().value!);
        bindings.set(folder, { binding, stamp });
      }
      return binding;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
