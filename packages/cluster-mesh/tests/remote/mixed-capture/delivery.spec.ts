// SPDX-License-Identifier: Apache-2.0

import { expect, it, vi } from 'vitest';
import type { Adapter, Cli, Page, Root, Source } from '../../../src/workstation/conversation/adapters/contract.js';
import type { ConversationChannel } from '../../../src/workstation/conversation/journal.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';

const tools: Cli[] = ['claude', 'codex', 'gemini', 'agy', 'vibe', 'muse', 'opencode'];

function stream(tool: Cli, index: number) {
  const sid = `fixture-${Math.floor(index / 2)}`;
  const root: Root = { sid, identity: `workstation-${index % 2}/${sid}`, pid: 12, start: '13', uid: 1000 };
  const binding = { root, cli: tool, pid: 15, start: '16', cwd: '/same', nativeId: 'same-native-id',
    sourceKey: 'same-source-id', version: 'fixture' };
  const events: Record<string, unknown>[] = [];
  const summary = async () => ({ state: 'idle' as const });
  const page = (kind: 'user' | 'text', text: string): Page =>
    ({ items: [{ kind, key: kind, turn: 'same-native-turn', text }], cursor: kind, partial: false });
  const close = vi.fn(async () => {});
  const poll = vi.fn<Source['poll']>(async () => page('text', `reply-${index} {"password":"material-${index}"}`));
  const source: Source = { caps: () => ({ history: true, follow: true, pieces: false, waits: false,
    context: false, reply: false, typed: false }), summary, close, poll,
    snapshot: async () => page('user', `question-${index}`) };
  let active: Root | null = root;
  let permitted = true;
  let qualified = true;
  const adapter: Adapter = { cli: tool, probe: async () => ({ state: 'bound', binding }), open: async () => source };
  const ch = 2 + Math.floor(index / 2);
  const channel: ConversationChannel = { ...root, root, ch, cliHost: tool, allowed: () => permitted,
    captureInstalled: async () => qualified,
    handoff: async dispatch => { if (permitted) dispatch(() => permitted); },
    send(record, current) {
      if (!current()) return 0;
      events.push(record);
      return Buffer.byteLength(JSON.stringify(record));
    } };
  const feed = new ConversationStream(root.identity, sid, { cliHost: tool, adapterFor: async () => adapter,
    inspectRoot: async () => active, installed: () => true, now: () => 1, onWithdrawn: vi.fn() });
  const watch = { v: 1, t: 'x-sx-watch', s: 1, ch, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 } as const;
  expect(feed.attach(channel, watch, false)).toBe(true);
  return { channel, feed, events, poll, close, watch,
    unqualify: () => { qualified = false; },
    revoke: () => { permitted = false; },
    reusePid: () => { active = { ...root, start: '99' }; } };
}

it('keeps concurrent readers and their retirement isolated across two workstation channels', async () => {
  const streams = tools.map(stream);
  try {
    await Promise.all(streams.map(item => item.feed.tick()));
    await Promise.all(streams.map(item => item.feed.tick()));
    for (const [index, item] of streams.entries()) {
      const body = JSON.stringify(item.events);
      expect(body).toContain(`question-${index}`);
      expect(body).toContain(`reply-${index}`);
      expect(body.match(/question-\d+/g)).toEqual([`question-${index}`]);
      expect(body.match(/reply-\d+/g)).toEqual([`reply-${index}`]);
      expect(body).not.toMatch(/material-|same-native/);
    }
    const [claude, codex, gemini, agy, vibe] = streams;
    claude!.feed.detach();
    expect(claude!.feed.attach({ ...claude!.channel, identity: 'new-revision' }, claude!.watch, true)).toBe(false);
    codex!.reusePid();
    gemini!.revoke();
    const before = gemini!.events.length;
    vibe!.poll.mockImplementationOnce(async () => {
      vibe!.unqualify();
      return { items: [{ kind: 'text', key: 'hidden', turn: 'same-native-turn',
        text: 'expired-receipt' }], cursor: 'next', partial: false };
    });
    agy!.poll.mockResolvedValueOnce({ items: [{ kind: 'text', key: 'new', turn: 'same-native-turn',
      text: 'sibling-progress' }], cursor: 'next', partial: false });
    await Promise.all(streams.map(item => item.feed.tick()));
    expect(codex!.close).toHaveBeenCalledOnce();
    expect(gemini!.events).toHaveLength(before);
    expect(JSON.stringify(agy!.events)).toContain('sibling-progress');
    expect(vibe!.close).toHaveBeenCalledOnce();
    expect(JSON.stringify(vibe!.events)).not.toContain('expired-receipt');
  } finally {
    await Promise.all(streams.map(item => item.feed.close()));
  }
});
