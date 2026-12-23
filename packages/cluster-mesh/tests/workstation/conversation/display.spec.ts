import { lstatSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forwardDisplay } from '../../../src/workstation/conversation/message-display.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { createConversationModule } from '../../../src/workstation/conversation/index.js';
import { answer, fakeClaude, SESSION, temporaryFolder, turnEnd, user } from './fixtures.js';

const close: (() => void)[] = [];
afterEach(() => { for (const dispose of close.splice(0)) dispose(); });

async function start() {
  const fake = fakeClaude([user('u', 'hello')]);
  const path = join(temporaryFolder(), 'display.sock');
  const env = { ...fake.env, SENTROPIC_MESSAGE_DISPLAY_SOCKET: path };
  const module = createConversationModule({ env, intervalMs: 5, findSession: pid => findClaudeSession(pid, fake) });
  close.push(() => module.dispose());
  const received: Record<string, any>[] = [];
  let allowed = true;
  module.watch({ ch: 2, pid: fake.pid, sid: 'native:demo', identity: 'one', allowed: () => allowed,
    handoff: async send => { if (allowed) send(() => allowed); }, send: record => {
    received.push(record);
    return Buffer.byteLength(JSON.stringify(record));
  } }, { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid: 'native:demo', afterCliSeq: 0, producer: null,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  await vi.waitFor(() => expect(received).toHaveLength(2));
  await vi.waitFor(() => expect(lstatSync(path).mode & 0o777).toBe(0o600));
  const input = { hook_event_name: 'MessageDisplay', session_id: SESSION, transcript_path: fake.path,
    cwd: '/work', message_id: 'msg_1', role: 'assistant', type: 'text' };
  const display = (text: string, more = {}) => new Promise<void>((resolve, reject) => {
    const socket = connect(path, () => socket.end(JSON.stringify({ ...input, text, ...more })));
    socket.on('error', reject).on('close', () => resolve());
  });
  const text = () => received.filter(event => event.kind === 'content_delta').map(event => event.payload.data.delta).join('');
  return { fake, display, text, received, revoke: () => { allowed = false; }, env, input };
}

describe('optional MessageDisplay source', () => {
  it('sends growing prefixes once before the finished record and only its missing suffix afterward', async () => {
    const { fake, display, text, received, env, input } = await start();
    async function* hook() { yield Buffer.from(JSON.stringify({ ...input, text: 'Hello' })); }
    await forwardDisplay(env.SENTROPIC_MESSAGE_DISPLAY_SOCKET, hook());
    await vi.waitFor(() => expect(text()).toBe('Hello'));
    await display('Hello');
    await display('Hello world');
    await vi.waitFor(() => expect(text()).toBe('Hello world'));
    await display('Hello');
    fake.append(answer('a', 'Hello world!'), turnEnd('end'));
    await vi.waitFor(() => expect(received.at(-1)?.kind).toBe('done'));
    expect(text()).toBe('Hello world!');
    expect(received.slice(1).every(event => event.payload.turnId === 'u')).toBe(true);
  });

  it('recovers a confirmed block when a local preview disagrees', async () => {
    const { fake, display, text, received } = await start();
    await display('partial');
    await vi.waitFor(() => expect(text()).toBe('partial'));
    fake.append(answer('a', 'different'), turnEnd('e'));
    await vi.waitFor(() => expect(received.at(-1)?.kind).toBe('done'));
    expect(received.some(event => event.payload.data.status === 'gap')).toBe(true);
    const final = received.filter(event => event.producer === received.at(-1)?.producer);
    expect(final[0]!.payload.data.status).toBe('capabilities');
    expect(final[0]!.producer).not.toBe(received[0]!.producer);
    expect(final.filter(event => event.kind === 'content_delta').map(event => event.payload.data.delta)).toEqual(['different']);
  });

  it('ignores private, wrong and late updates and checks consent again before sending', async () => {
    const { display, text, received, revoke } = await start();
    await display('PRIVATE', { session_id: 'foreign' });
    await display('PRIVATE', { transcript_path: '/elsewhere' });
    await display('PRIVATE', { type: 'thinking' });
    await display('PRIVATE', { agent_id: 'child' });
    await display('PRIVATE', { hook_event_name: 'PreToolUse' });
    await display('<system-reminder>PRIVATE</system-reminder>');
    await display('visible');
    await vi.waitFor(() => expect(text()).toBe('visible'));
    revoke();
    await display('visible PRIVATE');
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(JSON.stringify(received)).not.toContain('PRIVATE');
  });
});
