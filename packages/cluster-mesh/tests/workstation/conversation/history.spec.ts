import { afterEach, describe, expect, it, vi } from 'vitest';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { createConversationModule, type ConversationChannel } from '../../../src/workstation/conversation/index.js';
import { answer, fakeClaude, user, turnEnd } from './fixtures.js';

const dispose: (() => void)[] = [];
afterEach(() => { for (const close of dispose.splice(0)) close(); });

async function opened(count: number, last = 'end') {
  const fake = fakeClaude(Array.from({ length: count }, (_, i) =>
    user('u' + i, 'q' + i) + answer('a' + i, i === count - 1 ? last : 'a' + i) + turnEnd('e' + i)));
  const module = createConversationModule({ env: fake.env, findSession: pid => findClaudeSession(pid, fake), intervalMs: 5 });
  dispose.push(() => module.dispose());
  const events: Record<string, any>[] = [];
  const pages: Record<string, any>[] = [];
  let bytes = 0;
  let allowed = true;
  const channel: ConversationChannel = { ch: 2, sid: 'native:demo', identity: 'share', pid: fake.pid,
    handoff: async send => { if (allowed) send(() => allowed); },
    allowed: async () => allowed, send(record) {
      const size = Buffer.byteLength(JSON.stringify({ ...record, ch: 2, s: 123 }));
      if (record.t === 'sx.event') {
        events.push(record);
        bytes += size;
        queueMicrotask(grant);
      } else pages.push(record);
      return size;
    } };
  const base = { v: 1, ch: 2, sid: channel.sid, s: 1 };
  function grant() {
    module.watch(channel, { ...base, t: 'x-sx-watch', producer: null, afterCliSeq: 0, receivedThroughSeq: events.length,
      receivedThroughBytes: bytes, sendLimitSeq: events.length + 8, sendLimitBytes: bytes + 131_072 });
  }
  grant();
  await vi.waitFor(() => expect(events.at(-1)?.kind).toBe('done'));
  const older = (requestId: string, before: string | null, extra = {}) => module.watch(channel, {
    ...base, t: 'x-sx-history', requestId, before, producer: events[0]!.producer, ...extra,
  });
  return { fake, older, events, pages, revoke: () => { allowed = false; } };
}

describe('older history on demand', () => {
  it('paginates to the beginning once, leaving the live sequence intact', async () => {
    const { events, pages, older, fake } = await opened(40);
    expect(events[1]!.payload.turnId).toBe('u20');
    older('one', null);
    await vi.waitFor(() => expect(pages.at(-1)?.last).toBe(true));
    const cursor = pages.at(-1)!.before;
    expect(cursor).toMatch(/^[a-f0-9]{16}$/);
    expect(pages.length).toBeLessThanOrEqual(48);
    expect(pages.every((page, index) => page.index === index && page.t === 'x-sx-page')).toBe(true);
    older('stale', null);
    older('foreign', cursor, { producer: 'wrong' });
    older('two', cursor);
    await vi.waitFor(() => expect(pages.at(-1)?.before).toBeNull());
    const ids = (id: string) => pages.filter(p => p.requestId === id && p.event?.kind === 'status').map(p => p.event.turnId);
    expect([...ids('two'), ...ids('one')]).toEqual(Array.from({ length: 20 }, (_, i) => 'u' + i));
    expect(pages.every(p => p.requestId === 'one' || p.requestId === 'two')).toBe(true);
    const seq = events.at(-1)!.cliSeq;
    fake.append(user('new', 'after history'));
    await vi.waitFor(() => expect(events.at(-1)?.cliSeq).toBe(seq + 1));
  });

  it('retrieves the missing prefix of a large line and stops on withdrawal', async () => {
    const large = '🙂'.repeat(66_000);
    const { pages, events, older, revoke } = await opened(1, large);
    expect(events[0]!.payload.data.metadata.reason).toBe('partial-history');
    let text = events.filter(e => e.kind === 'content_delta').map(e => e.payload.data.delta).join('');
    let before = null;
    for (let page = 0; page < 4; page++) {
      const request = 'p' + page;
      older(request, before);
      await vi.waitFor(() => expect(pages.at(-1)).toMatchObject({ requestId: request, last: true }));
      text = pages.filter(p => p.requestId === request && p.event?.kind === 'content_delta')
        .map(p => p.event.data.delta).join('') + text;
      before = pages.at(-1)!.before;
      if (!before) break;
    }
    expect(before).toBeNull();
    expect(text).toEqual(large);
    const second = await opened(21);
    second.older('hold', null);
    second.revoke();
    revoke();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(second.pages).toEqual([]);
  });
});
