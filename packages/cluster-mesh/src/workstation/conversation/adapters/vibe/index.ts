// SPDX-License-Identifier: Apache-2.0

import type { Adapter, Binding, Root } from '../contract.js';
import { list, read } from './files.js';
import { digest } from './journal.js';
import { discover, VERSION, type Owner } from './process.js';
import { current } from './store.js';
import { openSource } from './source.js';

const defaults = { discover, list, read };
const sourceKey = (owner: Owner) => digest(JSON.stringify([owner.directory, owner.storeKey, owner.identity]));

function same(root: Root, left: Binding, right: Binding) {
  return left.cli === right.cli && left.root.sid === root.sid && left.root.identity === root.identity &&
    left.root.uid === root.uid && left.root.pid === root.pid && left.root.start === root.start &&
    left.pid === right.pid && left.start === right.start && left.cwd === right.cwd &&
    left.nativeId === right.nativeId && left.sourceKey === right.sourceKey && left.version === right.version;
}

export function createVibeAdapter(ports: typeof defaults = defaults): Adapter {
  async function resolve(root: Root, signal: AbortSignal) {
    signal.throwIfAborted();
    const owner = await ports.discover(root, signal);
    signal.throwIfAborted();
    if (typeof owner === 'string') return owner;
    if (owner.version !== VERSION) return 'unsupported' as const;
    const binding: Binding = { cli: 'vibe', root: { ...root }, pid: owner.pid, start: owner.start,
      cwd: owner.cwd, nativeId: owner.nativeId, version: owner.version, sourceKey: sourceKey(owner) };
    return { owner, binding };
  }

  return {
    cli: 'vibe',
    async probe(root, prior, signal) {
      try {
        const first = await resolve(root, signal);
        if (typeof first === 'string') return { state: first };
        if (prior && !same(root, prior, first.binding)) return { state: 'changed' };
        if (!await current(first.owner, ports.read, signal)) return { state: 'unsupported' };
        const second = await resolve(root, signal);
        if (typeof second === 'string') return { state: second };
        // discover() names a conversation only when the server holds one lock.
        return same(root, first.binding, second.binding) ? { state: 'bound', binding: second.binding, alone: true }
          : { state: 'changed' };
      } catch {
        signal.throwIfAborted();
        return { state: 'refused' };
      }
    },
    open: (binding, signal) => openSource(binding, signal, ports, async (expected, lifetime) => {
      const resolved = await resolve(expected.root, lifetime);
      if (typeof resolved === 'string' || !same(expected.root, expected, resolved.binding)) throw new Error('Vibe binding lost');
      return resolved.owner;
    }),
  };
}

export const adapter = createVibeAdapter();
