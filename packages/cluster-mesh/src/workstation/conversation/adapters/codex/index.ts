// SPDX-License-Identifier: Apache-2.0

import type { FileHandle } from 'node:fs/promises';
import type { Adapter, Binding, Probe, Root } from '../contract.js';
import { readRange, withFile } from '../../transcript-file.js';
import { discover, type Owner } from './process.js';
import { digest, metadata } from './rollout.js';
import { rolloutSource } from './source.js';

const VERSION = '0.177.1';
const HEADER_LIMIT = 64 * 1024;

type Ports = {
  discover: typeof discover;
  withFile: typeof withFile;
  now: () => number;
};

async function header(fd: FileHandle, size: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const head = await readRange(fd, 0, Math.min(size, HEADER_LIMIT));
  signal.throwIfAborted();
  const newline = head.indexOf(10);
  if (newline < 0) return undefined;
  return head.subarray(0, newline).toString('utf8');
}

function sourceKey(root: Root, owner: Owner, head: string) {
  return digest(JSON.stringify([root.sid, root.identity, root.pid, root.start, root.uid,
    owner.pid, owner.start, owner.boot, owner.executable, owner.file.path, owner.file.dev, owner.file.ino,
    owner.nativeId, digest(head)]));
}

function sameOwner(a: Owner, b: Owner) {
  return a.pid === b.pid && a.start === b.start && a.boot === b.boot && a.executable === b.executable &&
    a.cwd === b.cwd && a.nativeId === b.nativeId &&
    a.file.path === b.file.path && a.file.dev === b.file.dev && a.file.ino === b.file.ino;
}

function sameBinding(a: Binding, b: Binding) {
  return a.cli === b.cli && a.sourceKey === b.sourceKey && a.pid === b.pid && a.start === b.start &&
    a.cwd === b.cwd && a.nativeId === b.nativeId && a.version === b.version;
}

export function createCodexAdapter(ports: Ports = { discover, withFile, now: () => performance.now() }): Adapter {
  async function verify(root: Root, owner: Owner, signal: AbortSignal) {
    signal.throwIfAborted();
    const current = await ports.discover(root, signal);
    signal.throwIfAborted();
    return current.state === 'found' && sameOwner(owner, current.owner);
  }

  async function probe(root: Root, prior: Binding | null, signal: AbortSignal): Promise<Probe> {
    try {
      signal.throwIfAborted();
      const found = await ports.discover(root, signal);
      if (found.state !== 'found') return found.state === 'absent' && prior ? { state: 'changed' } : found;
      const { owner } = found;
      const head = await ports.withFile(owner.file, (fd, size) => header(fd, size, signal));
      if (!await verify(root, owner, signal)) return { state: 'changed' };
      if (head === null) return { state: 'changed' };
      if (head === undefined) return { state: prior ? 'changed' : 'absent' };
      const version = metadata(head, owner.nativeId, owner.cwd);
      if (version === undefined) return { state: 'refused' };
      if (version !== VERSION) return { state: 'unsupported' };
      const { pid, start, cwd, nativeId } = owner;
      const binding: Binding = { root: { ...root }, cli: 'codex', pid, start, cwd, nativeId,
        sourceKey: sourceKey(root, owner, head), version };
      return prior && !sameBinding(binding, prior) ? { state: 'changed' } : { state: 'bound', binding };
    } catch {
      signal.throwIfAborted();
      return { state: 'refused' };
    }
  }

  return {
    cli: 'codex',
    probe,
    async open(binding, outer) {
      binding = { ...binding, root: { ...binding.root } };
      const initial = await probe(binding.root, binding, outer);
      if (binding.cli !== 'codex' || initial.state !== 'bound') throw new Error('Codex binding unavailable');
      const abort = new AbortController();
      const { signal } = abort;
      outer.throwIfAborted();
      outer.addEventListener('abort', () => abort.abort(outer.reason), { once: true, signal });
      return rolloutSource(binding, abort, async use => {
        signal.throwIfAborted();
        const found = await ports.discover(binding.root, signal);
        if (found.state !== 'found') throw new Error('Codex owner unavailable');
        const { owner } = found;
        if (owner.pid !== binding.pid || owner.start !== binding.start || owner.cwd !== binding.cwd ||
            owner.nativeId !== binding.nativeId) throw new Error('Codex owner changed');
        const result = await ports.withFile(owner.file, async (fd, size) => {
          const head = await header(fd, size, signal);
          if (!head || sourceKey(binding.root, owner, head) !== binding.sourceKey) {
            throw new Error('Codex rollout changed');
          }
          const result = await use(fd, size);
          const current = await fd.stat();
          if (current.size < size || await header(fd, current.size, signal) !== head) {
            throw new Error('Codex rollout changed during read');
          }
          return result;
        });
        if (result === null || !await verify(binding.root, owner, signal)) throw new Error('Codex binding changed');
        return result;
      }, ports.now);
    },
  };
}

export const adapter: Adapter = createCodexAdapter();
