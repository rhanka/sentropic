import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  readTrustMachineId, resolveLocalRepoBindingAsync, safeRealpath, type LocalRepoBinding,
} from '../local/h2a/runtime/onboarding-core.js';

const CACHE_SIZE = 512;
const PARALLEL_GIT = 12;

function gitStamp(folder: string): string | undefined {
  let root = folder;
  for (;;) {
    const git = join(root, '.git');
    const marker = lstatSync(git, { bigint: true, throwIfNoEntry: false });
    if (marker) {
      if (!marker.isDirectory()) return;
      const headInfo = lstatSync(join(git, 'HEAD'), { throwIfNoEntry: false });
      if (!headInfo?.isFile() || headInfo.size > 4096) return;
      const head = readFileSync(join(git, 'HEAD'), 'utf8').trim();
      const ref = /^ref: (refs\/[\w./-]+)$/.exec(head)?.[1];
      if (ref?.split('/').includes('..')) return;
      const files = ['packed-refs', 'shallow', 'info/grafts', 'config', 'refs/replace', 'reftable', ...(ref ? [ref] : [])];
      const stamps = files.map(file => {
        const info = lstatSync(join(git, file), { bigint: true, throwIfNoEntry: false });
        return info && [info.dev, info.ino, info.ctimeNs].join(':');
      });
      return JSON.stringify([git, String(marker.ino), String(marker.dev), head, stamps]);
    }
    const parent = dirname(root);
    if (parent === root) return;
    root = parent;
  }
}

export function seatBindings(resolve = resolveLocalRepoBindingAsync) {
  const bindings = new Map<string, { stamp: string; binding: LocalRepoBinding }>();
  const machine = readTrustMachineId() ?? '';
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
      const binding = await resolve(folder, machine, signal);
      if (stamp !== gitStamp(folder)) return;
      if (binding && !binding.isLinkedWorktree && stamp !== undefined) {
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
