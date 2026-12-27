// SPDX-License-Identifier: Apache-2.0

import { isAbsolute } from 'node:path';
import type { Adapter, Binding, Cli, Probe, Root, Source } from '../contract.js';

export type Verify = (signal: AbortSignal) => Promise<boolean>;

export function sourceLifetime(parent: AbortSignal, verify: Verify, unavailable: string) {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const abort = () => close(parent.reason);
  function close(reason?: unknown) {
    parent.removeEventListener('abort', abort);
    lifetime.abort(reason);
  }
  if (parent.aborted) abort();
  else parent.addEventListener('abort', abort, { once: true });
  return {
    signal, close,
    async check() {
      signal.throwIfAborted();
      try {
        if (!(await verify(signal))) throw new Error(unavailable);
        signal.throwIfAborted();
      } catch (error) {
        close(error);
        throw error;
      }
    },
  };
}

export interface CaptureLease {
  binding: Binding;
  /** The authorized launcher rechecks consent, foreground ownership, process
   * identity and the active main conversation on every call. Metadata only. */
  verify: Verify;
}

function rootKey(root: Root): string {
  return JSON.stringify([root.sid, root.identity, root.pid, root.start, root.uid]);
}

function bindingKey(binding: Binding): string {
  return JSON.stringify([rootKey(binding.root), binding.cli, binding.pid, binding.start,
    binding.cwd, binding.nativeId, binding.sourceKey, binding.version]);
}

/** The launcher supplies the only route to a producer. No ambient discovery. */
export function captureAdapter<T extends CaptureLease>(
  cli: Cli,
  version: string,
  supportedId: RegExp,
  openSource: (lease: T, check: Verify, signal: AbortSignal) => Source,
): { adapter: Adapter; attach(lease: T): () => void } {
  const active = new Map<string, Set<T>>();

  function attach(input: T): () => void {
    const binding = { ...input.binding, root: { ...input.binding.root } };
    if (binding.cli !== cli || binding.version !== version || !supportedId.test(binding.nativeId) ||
        !binding.sourceKey || !isAbsolute(binding.cwd) ||
        !Number.isSafeInteger(binding.pid) || binding.pid <= 1 || !/^\d+$/.test(binding.start)) {
      throw new Error('Unsupported capture binding');
    }
    const lease = { ...input, binding };
    const key = rootKey(binding.root);
    const entries = active.get(key) ?? new Set<T>();
    active.set(key, entries);
    entries.add(lease);
    return () => {
      entries.delete(lease);
      if (!entries.size && active.get(key) === entries) active.delete(key);
    };
  }

  async function select(root: Root, prior: Binding | null, signal: AbortSignal) {
    signal.throwIfAborted();
    const key = rootKey(root);
    const entries = active.get(key);
    const lease = entries?.values().next().value;
    if (!lease) return { state: prior ? 'ended' : 'absent' } as const;
    if (entries!.size !== 1) return { state: 'ambiguous' } as const;
    if (prior && bindingKey(prior) !== bindingKey(lease.binding)) return { state: 'changed' } as const;
    const check: Verify = async checkSignal => {
      checkSignal.throwIfAborted();
      if (active.get(key) !== entries || entries!.size !== 1 || !entries!.has(lease)) return false;
      const ok = await lease.verify(checkSignal);
      checkSignal.throwIfAborted();
      return ok && active.get(key) === entries && entries!.size === 1 && entries!.has(lease);
    };
    try {
      if (!(await check(signal))) return { state: 'refused' } as const;
    } catch {
      signal.throwIfAborted();
      return { state: 'refused' } as const;
    }
    return { state: 'bound', lease, check } as const;
  }

  return {
    attach,
    adapter: {
      cli,
      async probe(root, prior, signal): Promise<Probe> {
        const selected = await select(root, prior, signal);
        if (selected.state !== 'bound') return selected;
        const binding = selected.lease.binding;
        return { state: 'bound', binding: { ...binding, root: { ...binding.root } } };
      },
      async open(binding, signal) {
        const selected = await select(binding.root, binding, signal);
        if (selected.state !== 'bound') throw new Error('Capture binding unavailable');
        return openSource(selected.lease, selected.check, signal);
      },
    },
  };
}
