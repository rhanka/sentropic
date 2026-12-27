// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mailKey } from '../../../../src/workstation/agent-terminal/messages/journal.js';
import { openBridge } from '../../../../src/workstation/agent-terminal/messages/bridge.js';
import { createMessages, type Messages } from '../../../../src/workstation/agent-terminal/messages/index.js';

/** The same forms as `h2a mcp-serve`, with one other session that echoes. */
const SERVER = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = process.argv[2], box = [{ id: 'm1', type: 'event', target: { instance: 'stp:me' }, createdAt: '2026-12-23T12:00:00Z', actor: { instance: 'codex:peer' }, body: { kind: 'message', topic: 'MESSAGE', text: 'first' } }];
const old = ['11', '13'].map((hour) => ({ id: 'o' + hour, createdAt: '2026-12-23T' + hour + ':00:00Z', actor: { instance: 'codex:peer' }, body: { text: hour } }));
let asked = 0;
appendFileSync(log, 'open\\n');
const reply = (id, value, isError) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError } : {}) } }));
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') { console.log('not json'); console.log('{"jsonrpc":"2.0","method":"notifications/x"}'); return console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} })); }
  if (id === undefined) return;
  const { name, arguments: args } = params;
  if (name === 'h2a_identity_status') return reply(id, (asked += 1) < 2 ? { state: 'identity_pending' } : { state: 'identity_ready', instance: 'stp:me' });
  if (name === 'h2a_discover_sessions') return reply(id, { sessions: [{ instance: 'stp:me', host: 'stp' }, { instance: 'codex:peer', host: 'codex', workspace: { path: '/work' } }, { host: 'broken' }] });
  if (name === 'h2a_inbox') return reply(id, { envelopes: args.instance === 'stp:me' ? box : args.instance === 'stp:before' ? old : [] });
  if (name === 'h2a_conductor') return reply(id, args.workspacePath === process.cwd() ? { conductor: 'stp:me', live: true, expiresAt: 'later' } : { conductor: null, live: false, ...(args.workspacePath === '/unknown' && { reason: 'claim-dormant' }) });
  if (name !== 'h2a_send' || args.backend !== 'local') return reply(id, { error: 'unexpected tool arguments' }, true);
  if (args.to === 'die') process.exit(3);
  if (args.to !== 'codex:peer') return reply(id, { error: 'unknown recipient ' + args.to }, true);
  box.push({ id: 'm' + (box.length + 1), type: 'message', createdAt: '', actor: { instance: args.to }, body: { text: 'echo ' + args.message } });
  reply(id, { ok: true, envelope: { id: 'out1' } });
}).on('close', () => { appendFileSync(log, 'end\\n'); process.exit(0); });
`;
let folder: string, log: string, messages: Messages;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'stp-messages-'));
  log = join(folder, 'log');
  writeFileSync(join(folder, 'server.mjs'), SERVER);
  messages = createMessages({ folder, verify: async (envelope, from, box) => envelope.id === 'm1' && from === 'codex:peer' && box === 'stp:me', open: () => openBridge({ command: process.execPath, args: [join(folder, 'server.mjs'), log], cwd: folder, env: {} }) });
});
afterEach(async () => { vi.useRealTimers(); await messages.close(); rmSync(folder, { recursive: true, force: true }); });

it('counts, reads once, sends and lists the other sessions', async () => {
  expect(await messages.count()).toBe(1);
  expect(messages.name()).toBe('stp:me');
  const first = await messages.read(), seen = new Set(first.map(mailKey));
  expect(first).toEqual([{ box: 'stp:me', id: 'm1', from: 'codex:peer', at: '2026-12-23T12:00:00Z', text: 'first', verified: true }]);
  expect(await messages.count(seen)).toBe(0);
  expect(await messages.send('codex:peer', 'hello')).toBe('out1');
  expect((await messages.read([], seen)).map(({ text, verified }) => [text, verified])).toEqual([['echo hello', false]]);
  expect(await messages.sessions()).toEqual([{ name: 'codex:peer', cli: 'codex', folder: '/work' }]);
  await messages.close();
  expect(readFileSync(log, 'utf8')).toBe('open\nend\n');
});

it('reads what waits under an older address of the session, from its start only, and tells who holds the seat', async () => {
  const since = Date.parse('2026-12-23T12:30:00Z');
  expect((await messages.read([{ instance: 'stp:before', since }, { instance: 'stp:me', since: 0 }])).map(({ id }) => id)).toEqual(['o13', 'm1']);
  expect((await messages.read([{ instance: 'stp:before', since }])).map(m => m.id)).toEqual(['o13', 'm1']);
  expect(await messages.seat()).toEqual({ mine: true, holder: 'stp:me', until: 'later' });
});

it('does not take a seat that h2a cannot tell for a free one', async () => {
  const at = (path: string) => createMessages({ folder: path, open: () => openBridge({ command: process.execPath, args: [join(folder, 'server.mjs'), log], cwd: folder, env: {} }) });
  const [free, unknown] = [at('/free'), at('/unknown')];
  try {
    expect(await free.seat()).toEqual({ mine: false, holder: null, until: null });
    await expect(unknown.seat()).rejects.toThrow('the seat of conductor is not known (claim-dormant), so the messages wait');
  } finally { await Promise.all([free.close(), unknown.close()]); }
});

it('gives the cause of a refusal and keeps the same child', async () => {
  await expect(messages.send('nobody', 'hello')).rejects.toThrow('unknown recipient nobody');
  expect(await messages.count()).toBe(1);
  expect(readFileSync(log, 'utf8')).toBe('open\n');
});

it('starts nothing before the first need, and starts again after the child died', async () => {
  expect(() => readFileSync(log)).toThrow();
  await expect(messages.send('die', 'hello')).rejects.toThrow('ended');
  // Left alone for a moment, then tried again.
  await expect(messages.count()).rejects.toThrow('ended');
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6_000 });
  expect(await messages.count()).toBe(1);
  expect(readFileSync(log, 'utf8')).toBe('open\nopen\n');
});

it('forwards pane facts without inheriting the calling agent identity in ordinary sessions', async () => {
  const env = { PATH: folder, HOME: folder, H2A_NATIVE_PTY_SESSION: 'pane', H2A_SESSION_CLASS: 'shell',
    H2A_NATIVE_PRESENCE_PID: '999', H2A_INSTANCE: 'other', CODEX_THREAD_ID: 'other' };
  writeFileSync(join(folder, 'h2a'), '#!' + process.execPath + '\n' +
    "require('node:fs').writeFileSync('env', JSON.stringify(process.env));\n", { mode: 0o700 });
  const client = createMessages({ folder, env });
  try {
    await expect(client.count()).rejects.toThrow();
    const child = JSON.parse(readFileSync(join(folder, 'env'), 'utf8'));
    expect(child).toMatchObject({ H2A_NATIVE_PTY_SESSION: 'pane', H2A_SESSION_CLASS: 'shell', H2A_NATIVE_PRESENCE_PID: String(process.pid) });
    expect(child.H2A_INSTANCE).toBeUndefined();
    expect(child.CODEX_THREAD_ID).toBeUndefined();
  } finally { await client.close(); }
});

it('requires the signed event shape and target, and reads only, even across a reconnect', async () => {
  const actor = { instance: 'codex:one' }, body = { kind: 'message', topic: 'MESSAGE', text: 'hello' };
  const valid = { actor, type: 'event', body, target: { instance: 'stp:a' }, createdAt: new Date().toISOString() };
  const envelopes = [valid, { ...valid, type: 'request' }, { ...valid, body: { ...body, kind: 'other' } },
    { ...valid, body: { ...body, topic: 'other' } }, { ...valid, body: { ...body, text: 5 } },
    { ...valid, target: { instance: 'another' } }].map((entry, i) => ({ ...entry, id: String(i) }));
  const verify = vi.fn(async () => true);
  let name = 'stp:a', down = false;
  const read = vi.fn();
  const client = createMessages({ folder, verify, open: () => ({
    close: async () => {},
    async call(tool, args) {
      if (down) throw Error('lost');
      if (tool === 'h2a_identity_status') return { state: 'identity_ready', instance: name };
      read(tool, args);
      return { envelopes };
    },
  }) });
  try {
    const first = await client.read();
    expect(first.map(m => m.verified)).toEqual([true, false, false, false, false, false]);
    expect(verify).toHaveBeenCalledTimes(1);
    down = true;
    await expect(client.read()).rejects.toThrow();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 });
    down = false;
    name = 'stp:b';
    const again = await client.read([{ instance: 'stp:a', since: 0 }], new Set(first.map(mailKey)));
    expect(again.map(m => m.box)).toEqual(Array(6).fill('stp:b'));
    expect(read.mock.calls).toEqual(['stp:a', 'stp:b', 'stp:a'].map(instance => ['h2a_inbox', { action: 'read', instance }]));
  } finally { await client.close(); }
});

it('says that h2a is missing', async () => {
  const none = createMessages({ folder, env: { PATH: folder } });
  await expect(none.count()).rejects.toThrow('h2a is not on the PATH');
  await none.close();
});
