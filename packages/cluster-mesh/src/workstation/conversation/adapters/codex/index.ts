// SPDX-License-Identifier: Apache-2.0

import type { Adapter, Binding, Probe, Root } from '../contract.js';
import { fileKey, withFile } from '../../transcript-file.js';
import { discover, type Owner } from './process.js';
import { digest, header, metadata, VERSION } from './rollout.js';
import { rolloutSource } from './source.js';

type Ports = {
  discover: typeof discover;
  withFile: typeof withFile;
  now: () => number;
};

function sourceKey(root: Root, owner: Owner, head: string) {
  return digest(JSON.stringify([root.sid, root.identity, root.pid, root.start, root.uid,
    owner.pid, owner.start, owner.boot, owner.executable, owner.file.path, fileKey(owner.file),
    owner.nativeId, digest(head)]));
}

function sameOwner(a: Owner, b: Owner) {
  return a.pid === b.pid && a.start === b.start && a.boot === b.boot && a.executable === b.executable &&
    a.cwd === b.cwd && a.nativeId === b.nativeId &&
    a.file.path === b.file.path && fileKey(a.file) === fileKey(b.file);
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
    return current.state === 'found' && sameOwner(owner, current.owner) ? current : undefined;
  }

  async function probe(root: Root, prior: Binding | null, signal: AbortSignal): Promise<Probe> {
    try {
      signal.throwIfAborted();
      const found = await ports.discover(root, signal);
      if (found.state !== 'found') return found.state === 'absent' && prior ? { state: 'changed' } : found;
      if (found.unsettled && !prior) return { state: 'ambiguous' };
      const { owner } = found;
      const head = await ports.withFile(owner.file, (fd, size) => header(fd, size, signal));
      const current = await verify(root, owner, signal);
      if (!current) return { state: 'changed' };
      if (head === null) return { state: 'changed' };
      if (head === undefined) return { state: prior ? 'changed' : 'absent' };
      if (!metadata(head, owner.nativeId, owner.cwd)) return { state: 'refused' };
      const { pid, start, cwd, nativeId } = owner;
      const binding: Binding = { root: { ...root }, cli: 'codex', pid, start, cwd, nativeId,
        // discover() finds only a running program of this version.
        sourceKey: sourceKey(root, owner, head), version: VERSION };
      return prior && !sameBinding(binding, prior) ? { state: 'changed' } :
        { state: 'bound', binding, alone: current.alone === true };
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
