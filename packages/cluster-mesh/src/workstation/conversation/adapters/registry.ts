// SPDX-License-Identifier: Apache-2.0

import { readRoot } from '../claude-session.js';
import { adapter as claude, type ClaudeAdapter } from './claude/index.js';
import type { Adapter, Binding, Cli, Probe, Root } from './contract.js';
export { cliHost } from './contract.js';
export { readRoot } from '../claude-session.js';

/** A lease of the launcher comes first. Without one, the reader of the live process is the proof, or says what is missing. */
function leasedOrLive(leased: Adapter, live: Adapter): Adapter {
  return {
    cli: leased.cli,
    ...(live.polled ? { polled: leasedOrLive(leased, live.polled) } : {}),
    async probe(root, prior, signal) {
      const first = await leased.probe(root, prior, signal);
      if (first.state !== 'unsupported' && !(prior && first.state === 'changed')) return first;
      return live.probe(root, prior, signal);
    },
    async open(binding, signal) {
      try { return await leased.open(binding, signal); }
      catch {
        signal.throwIfAborted();
        return live.open(binding, signal);
      }
    },
  };
}

/** Without its reader, a tool keeps the launcher alone: its session stays a terminal. */
async function withLive(cli: 'agy' | 'muse', load: () => Promise<unknown>) {
  const leased = (await import('../../local/h2a/runtime/remote-agent/capture-launcher.js')).launcherAdapters[cli];
  const { adapter: live } = await load().catch(() => ({})) as { adapter?: Adapter };
  return { adapter: live?.cli === cli ? leasedOrLive(leased, live) : leased };
}

// The cast keeps independently shipped lanes optional in a TypeScript build.
const loaders = {
  codex: () => import('./codex/index.js' as string),
  gemini: async () => ({ adapter: (await import(
    '../../local/h2a/runtime/remote-agent/capture-launcher.js')).launcherAdapters.gemini }),
  agy: () => withLive('agy', () => import('./agy/native.js' as string)),
  vibe: () => import('./vibe/index.js' as string),
  muse: () => withLive('muse', () => import('./muse/native.js' as string)),
  opencode: async () => ({ adapter: (await import(
    '../../local/h2a/runtime/remote-agent/capture-launcher.js')).launcherAdapters.opencode }),
} satisfies Record<Exclude<Cli, 'claude'>, () => Promise<unknown>>;

export function createRegistry(claudeAdapter: ClaudeAdapter = claude) {
  return async (host: Cli | null): Promise<Adapter | null> => {
    if (!host) return null;
    if (host === 'claude') return claudeAdapter;
    // Native lanes ship independently. Node resolves the emitted index.js
    // without requiring the other adapters to exist at build time.
    try {
      const { adapter } = await loaders[host]() as { adapter?: Adapter };
      return adapter?.cli === host ? adapter : null;
    } catch {
      return null;
    }
  };
}

export function isClaudeAdapter(adapter: Adapter | null): adapter is ClaudeAdapter {
  return adapter?.cli === 'claude' && 'lookup' in adapter;
}

export function sameBinding(a: Binding, b: Binding): boolean {
  return a.root.identity === b.root.identity && a.root.sid === b.root.sid && a.root.pid === b.root.pid &&
    a.root.start === b.root.start && a.root.uid === b.root.uid &&
    a.cli === b.cli && a.pid === b.pid && a.start === b.start && a.cwd === b.cwd &&
    a.nativeId === b.nativeId && a.sourceKey === b.sourceKey && a.version === b.version;
}

export async function probeRoot(adapter: Adapter, root: Root, prior: Binding | null, signal: AbortSignal,
  inspect = readRoot): Promise<Probe> {
  const current = async () => {
    signal.throwIfAborted();
    const live = await inspect(root.sid, root.identity, root.pid);
    signal.throwIfAborted();
    return live?.start === root.start && live.uid === root.uid;
  };
  if (!await current()) return { state: 'changed' };
  const result = await adapter.probe(root, prior, signal);
  if (!await current()) return { state: 'changed' };
  if (result.state !== 'bound') return result;
  const binding = result.binding;
  if (binding.cli !== adapter.cli || binding.root.pid !== root.pid || binding.root.sid !== root.sid ||
      binding.root.identity !== root.identity || binding.root.start !== root.start || binding.root.uid !== root.uid ||
      (prior && !sameBinding(prior, binding))) return { state: 'changed' };
  // Native ports may reuse their own metadata objects on a later probe.
  // Claude's adapter already owns its binding and uses it as a WeakMap key.
  return isClaudeAdapter(adapter) ? result : {
    ...result, binding: Object.freeze({ ...binding, root: Object.freeze({ ...binding.root }) }),
  };
}
