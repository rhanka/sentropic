// SPDX-License-Identifier: Apache-2.0

import type { FileHandle } from 'node:fs/promises';
import type { Adapter, Binding, Probe, Root } from '../contract.js';
import { readRange, withFile } from '../../transcript-file.js';
import { digest } from '../codex/rollout.js';
import { rolloutSource } from '../codex/source.js';
import { isMain, museProjector, namesConversation } from './log.js';
import { sharedReading } from '../shared-reading.js';
import { holders } from './proc.js';
import { discover, isMuse, type Others, type Owner } from './process.js';

const VERSION = '1.5.5-R11585.1';
const HEADER_LIMIT = 256 * 1024;

type Ports = { discover: typeof discover; withFile: typeof withFile; now: () => number };

const defaults: Ports = { discover, withFile, now: () => performance.now() };

function sameBinding(a: Binding, b: Binding) {
  return a.cli === b.cli && a.sourceKey === b.sourceKey && a.pid === b.pid && a.start === b.start &&
    a.cwd === b.cwd && a.nativeId === b.nativeId && a.version === b.version;
}

/** Bind the live process, its open log and the first record that names the conversation. Without `others`, each search reads afresh. */
export function createMuseNativeAdapter(ports: Ports = defaults, others?: Others): Adapter {
  async function header(fd: FileHandle, size: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const head = await readRange(fd, 0, Math.min(size, HEADER_LIMIT));
    signal.throwIfAborted();
    return head.subarray(0, head.lastIndexOf(10) + 1).toString('utf8').split('\n')
      .find(namesConversation);
  }

  const bindingOf = (root: Root, owner: Owner, head: string): Binding => ({
    root: { ...root }, cli: 'muse', pid: owner.pid, start: owner.start, cwd: owner.cwd, nativeId: owner.nativeId,
    version: owner.version, sourceKey: digest(JSON.stringify([root.sid, root.identity, root.pid, root.start, root.uid,
      owner, digest(head)])),
  });

  async function verify(root: Root, owner: Owner, signal: AbortSignal) {
    const current = await ports.discover(root, signal, null);
    signal.throwIfAborted();
    return current.state === 'found' && JSON.stringify(current.owner) === JSON.stringify(owner);
  }

  async function probe(root: Root, prior: Binding | null, signal: AbortSignal): Promise<Probe> {
    signal.throwIfAborted();
    try {
      const found = await ports.discover(root, signal, others);
      if (found.state !== 'found') return found.state === 'absent' && prior ? { state: 'changed' } : found;
      const { owner } = found;
      if (owner.version !== VERSION) return { state: 'unsupported' };
      const head = await ports.withFile(owner.file, (fd, size) => header(fd, size, signal));
      if (head === null || !await verify(root, owner, signal)) return { state: 'changed' };
      if (head === undefined) return { state: prior ? 'changed' : 'absent' };
      if (!isMain(head, owner.nativeId, owner.cwd)) return { state: 'refused' };
      const binding = bindingOf(root, owner, head);
      // discover() finds an owner only when Muse and its server hold one conversation log.
      return prior && !sameBinding(binding, prior) ? { state: 'changed' } : { state: 'bound', binding, alone: true };
    } catch {
      signal.throwIfAborted();
      return { state: 'refused' };
    }
  }

  return {
    cli: 'muse',
    probe,
    async open(input, outer) {
      const binding = { ...input, root: { ...input.root } };
      const initial = await probe(binding.root, binding, outer);
      if (binding.cli !== 'muse' || initial.state !== 'bound') throw new Error('Muse binding unavailable');
      const abort = new AbortController();
      const { signal } = abort;
      outer.throwIfAborted();
      outer.addEventListener('abort', () => abort.abort(outer.reason), { once: true, signal });
      return rolloutSource(binding, abort, async use => {
        signal.throwIfAborted();
        const found = await ports.discover(binding.root, signal, others);
        if (found.state !== 'found') throw new Error('Muse owner unavailable');
        const { owner } = found;
        const result = await ports.withFile(owner.file, async (fd, size) => {
          const head = await header(fd, size, signal);
          if (!head || !sameBinding(bindingOf(binding.root, owner, head), binding)) throw new Error('Muse log changed');
          const value = await use(fd, size);
          const { size: current } = await fd.stat();
          if (current < size || await header(fd, current, signal) !== head) throw new Error('Muse log changed during read');
          return value;
        });
        if (result === null || !await verify(binding.root, owner, signal)) throw new Error('Muse binding changed');
        return result;
      }, ports.now, museProjector(binding.nativeId));
    },
  };
}

/** One table of the Muse processes for all the pages and summaries of this agent. */
const table = sharedReading(signal => holders('/proc', process.getuid!(), isMuse, signal));

export const adapter: Adapter = { ...createMuseNativeAdapter(), polled: createMuseNativeAdapter(defaults, table) };
