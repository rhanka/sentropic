// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { delivery } from '../../../../src/workstation/agent-terminal/messages/delivery.js';
import { dispatch } from '../../../../src/workstation/agent-terminal/messages/dispatch.js';
import { createMessages, type Messages } from '../../../../src/workstation/agent-terminal/messages/index.js';
import { createSessionStore } from '../../../../src/workstation/agent-terminal/session/store.js';
import type { PeerMessage, Session } from '../../../../src/workstation/agent-terminal/types.js';
import { createDesk } from '../terminal/support.js';

const mail = (text: string, box = 'stp:a', from = 'codex:p'): PeerMessage => ({
  text, from, box, id: 'same', verified: true, at: 'noon',
});
let root: string, session: Session, inbox: PeerMessage[], messages: Messages, lines: string[];
const screen = { line: (kind: string, value: string) => { lines.push(`${kind}: ${value}`); } };
const open = (id?: string) => createSessionStore({ folder: root, env: { HOME: root } }).open(id);
async function restart() {
  await session.close();
  session = await open(session.id);
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'stp-mail-'));
  session = await open();
  lines = [];
  inbox = [];
  messages = { name: () => 'stp:a', read: async () => inbox, count: async () => inbox.length,
    seat: async () => ({ mine: false, holder: null, until: null }), sessions: async () => [], close: async () => {},
    send: async () => 'out' };
});
afterEach(async () => { await session.close(); rmSync(root, { recursive: true, force: true }); });

it('stores arrivals during a tool, recovers in order with an empty inbox and handles each triple once', async () => {
  const reader = delivery(session, messages, screen);
  reader.pause();
  inbox = [mail('first'), mail('first'), mail('second', 'stp:b'), mail('third', 'stp:b', 'codex:q')];
  const snapshot = structuredClone(inbox);
  await Promise.all([reader.poll(), reader.poll()]);
  expect(inbox).toEqual(snapshot);
  expect(lines.join()).not.toContain('first');
  expect(session.mail().pending.map(m => m.text)).toEqual(['first', 'second', 'third']);
  reader.stop();
  await restart();
  inbox = [];
  const next = delivery(session, messages, screen);
  expect(await next.poll()).toBe(3);
  expect(lines.filter(line => line.startsWith('message'))).toEqual(['message: first', 'message: second', 'message: third']);
  expect(session.history()).toEqual([]);
  await restart();
  inbox = snapshot;
  expect(await delivery(session, messages, screen).poll()).toBe(0);
  expect(session.mail().pending).toEqual([]);
});

it('carries handled keys but no bodies into a cleared conversation using the same mailbox', async () => {
  inbox = [mail('old')];
  const reader = delivery(session, messages, screen);
  await reader.poll();
  await session.close();
  session = await open();
  expect(await delivery(session, messages, screen, undefined, reader.seen).poll()).toBe(0);
  await restart();
  expect(await delivery(session, messages, screen).poll()).toBe(0);
});

it('shows a waiting receipt after /clear when the poll stopped before display', async () => {
  const desk = createDesk(), append = session.append;
  inbox = [mail('waiting'), mail('later', 'stp:b')];
  session.append = async record => {
    if (record.type === 'received' && record.message.box === 'stp:b') throw Error('poll interrupted');
    await append(record);
  };
  messages.count = async () => {
    await vi.waitFor(() => expect(desk.out).toContain('poll interrupted'));
    return inbox.length;
  };
  desk.parts = { messages, store: { list: async () => [], open: vi.fn(open).mockResolvedValueOnce(session) } };
  desk.typed = ['', '/clear', '/inbox'];
  try {
    expect(await desk.run()).toBe(0);
    expect(session.mail().pending).toEqual([inbox[0]]);
    expect(desk.out.match(/\| waiting/g)).toHaveLength(1);
    expect(desk.out).toMatch(/New conversation\.[\s\S]*\| waiting/);
  } finally { desk.remove(); }
});

it('does not mark seen on a failed write or show a queued body until the turn ends', async () => {
  const reader = delivery(session, messages, screen);
  inbox = [mail('arrived')];
  const append = vi.spyOn(session, 'append').mockResolvedValueOnce().mockRejectedValueOnce(Error('full'));
  expect(await reader.poll()).toBe(-1);
  expect(reader.seen.size).toBe(0);
  append.mockRestore();
  reader.pause();
  await reader.poll();
  expect(lines.join()).not.toContain('arrived');
  await reader.resume();
  expect(lines.join()).toContain('ID same, signature verified');
  await restart();
  expect(await delivery(session, messages, screen).poll()).toBe(0);
});

it('recovers a displayed conductor request once and commits the batch with the prompt', async () => {
  inbox = [mail('/loop off')];
  const give = vi.fn();
  await delivery(session, messages, screen, give).poll();
  await restart();
  await delivery(session, messages, screen, give).poll();
  expect(give).toHaveBeenCalledTimes(2); // offered again because no turn started
  expect(lines.filter(line => line.includes('/loop off'))).toHaveLength(1);
  await session.append({ type: 'prompt', turn: '1', text: 'peer', origin: { from: 'messages', messages: inbox } });
  await restart();
  await delivery(session, messages, screen, give).poll();
  expect(give).toHaveBeenCalledTimes(2);
  expect(session.mail().pending).toEqual([]);
});

it('keeps a missing box pending without blocking live mail', async () => {
  inbox = [mail('old')];
  await delivery(session, messages, screen, vi.fn()).poll();
  await restart();
  inbox = [mail('live', 'stp:b')];
  const give = vi.fn(), reader = delivery(session, messages, screen, give);
  await reader.poll();
  expect(give).toHaveBeenCalledWith(mail('live', 'stp:b'));
  inbox.push(mail('old'));
  await reader.poll();
  expect(give).toHaveBeenLastCalledWith(mail('old'));
  expect(give).toHaveBeenCalledTimes(2);
});

it('checks a waiting conductor message again after a key revocation', async () => {
  inbox = [mail('request')];
  await delivery(session, messages, screen, vi.fn()).poll();
  await restart();
  inbox[0]!.verified = false;
  const give = vi.fn();
  await delivery(session, messages, screen, give).poll();
  expect(give).not.toHaveBeenCalled();
});

it('writes the intent before dispatch, counts it once, and pairs the receipt by attempt', async () => {
  const send = vi.fn(async () => {
    expect(session.mail().uncertain).toMatchObject([{ to: 'peer', text: 'hi' }]);
    return 'env:42';
  });
  const append = vi.spyOn(session, 'append').mockRejectedValueOnce(Error('full'));
  await expect(dispatch(session, { send }, 'peer', 'hi')).rejects.toThrow('full');
  expect(send).not.toHaveBeenCalled();
  expect(await dispatch(session, { send }, 'peer', 'hi')).toBe('env:42');
  expect(append).toHaveBeenLastCalledWith({ type: 'sent', attempt: expect.any(String), envelopeId: 'env:42' });
  await restart();
  expect(session.mail().uncertain).toEqual([]);
  expect(session.exchanges()).toHaveLength(1);
});

it('allows the identical send after restart when no transport opened', async () => {
  await session.append({ type: 'address', instance: 'stp:a' });
  const absent = createMessages({ folder: root, env: { HOME: root, PATH: root } });
  try {
    await expect(dispatch(session, absent, 'peer', 'hi')).rejects.toThrow('did not leave');
  } finally { await absent.close(); }
  await restart();
  expect(session.work().some(work => work.sent)).toBe(false);
  expect(await dispatch(session, messages, 'peer', 'hi')).toBe('out');
  expect(session.exchanges()).toHaveLength(1);
});

it.each(['timeout', 'no ID', 'receipt write'])('leaves an uncertain %s pending across restart without a blind retry', async failure => {
  const send = vi.fn(async () => {
    if (failure === 'timeout') throw Error('late');
    if (failure === 'receipt write') vi.spyOn(session, 'append').mockRejectedValueOnce(Error('full'));
    return failure === 'no ID' ? '' : 'env:1';
  });
  await expect(dispatch(session, { send }, 'peer', 'hi')).rejects.toThrow('uncertain');
  await restart();
  await expect(dispatch(session, { send }, 'peer', 'hi')).rejects.toThrow('uncertain');
  expect(send).toHaveBeenCalledTimes(1);
  await expect(dispatch(session, { send }, 'peer', 'é'.repeat(4097))).rejects.toThrow('8192');
});
