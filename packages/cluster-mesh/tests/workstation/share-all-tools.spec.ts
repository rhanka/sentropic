/** `h2a remote on --all` with every tool: proof, reasons and preview (design B, B2 and B3). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Adapter, Binding, Cli, Item, Probe } from '../../src/workstation/conversation/adapters/contract.js';
import { findCapture } from '../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import { nativeCatalogueSid as sid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';

type Fake = { tools: Cli[]; conversation?: string; state?: Exclude<Probe['state'], 'bound'>; page?: () => Item[] };
/** What the live process of each session shows, by session. */
const live = vi.hoisted(() => new Map<string, unknown>()) as Map<string, Fake>;
vi.mock('../../src/workstation/conversation/adapters/registry.js', async importOriginal => ({
  ...await importOriginal<object>(),
  createRegistry: () => async (cli: Cli): Promise<Adapter> => ({ cli,
    async probe(root, _prior, signal) {
      const fake = live.get(root.sid);
      if (!fake?.tools.includes(cli)) return { state: 'absent' };
      if (fake.state === 'ended') await new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
      if (fake.state) return { state: fake.state };
      const binding: Binding = { root, cli, pid: root.pid, start: root.start, cwd: '/fixture', version: '1', sourceKey: 'log',
        nativeId: fake.conversation ?? 'one' };
      return { state: 'bound', binding };
    },
    async open({ root }) {
      const items = live.get(root.sid)?.page?.() ?? [];
      return { snapshot: async () => ({ items, cursor: '', partial: false }), close: async () => {} } as never;
    } }),
}));
afterEach(() => { live.clear(); vi.restoreAllMocks(); });

const gap: Item = { kind: 'gap', key: 'gap', turn: 'gap' };
const text: Item = { kind: 'text', key: 'text', turn: 'turn', text: 'hello' };
const row = (id: string, cliHost?: Cli) => ({ id, generation: `g-${id}`, incarnation: `i-${id}`, status: 'running' as const,
  socketPath: '/nowhere', pid: process.pid, startedAt: 10, ...(cliHost && { cliHost }) });

describe('why a conversation is not readable', () => {
  const find = (fake: Fake, tool: Exclude<Cli, 'claude'> = 'codex') => { live.set(sid('s'), fake); return findCapture(tool, sid('s'), row('s'), 'revision'); };

  it.each([
    ['codex', 'unsupported', 'other version'], ['codex', 'absent', 'no open file'], ['vibe', 'ambiguous', 'several conversations'],
    ['codex', 'refused', 'cannot be verified'], ['codex', 'changed', 'busy'], ['muse', 'unsupported', 'other version or no open file'],
    ['agy', 'unsupported', 'other version or no open file'], ['opencode', 'unsupported', 'no proof from its launcher'],
  ] as const)('says it for %s when the finder answers %s', async (tool, state, missing) => {
    expect(await find({ tools: [tool], state }, tool)).toEqual({ missing });
  });

  it('calls a finder that does not answer in time busy', async () => {
    expect(await find({ tools: ['codex'], state: 'ended' })).toEqual({ missing: 'busy' });
  });

  it('reads the first page once more before it calls it too large', async () => {
    const unreadable = async (page: () => Item[]) => {
      const found = await find({ tools: ['codex'], page });
      return 'proof' in found ? found.unreadable() : found.missing;
    };
    const page = vi.fn(() => [gap]);
    expect(await unreadable(page)).toBe('too large or in an unknown form');
    expect(page).toHaveBeenCalledTimes(2);
    page.mockReturnValueOnce([gap]).mockReturnValueOnce([gap, text]);
    expect(await unreadable(page)).toBeUndefined();
    expect(await unreadable(() => [])).toBeUndefined();
  });
});
