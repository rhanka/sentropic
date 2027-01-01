// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync,
  statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSessionStore } from '../../../../src/workstation/agent-terminal/session/store.js';
import type { HandResult, Session, SessionRecord } from '../../../../src/workstation/agent-terminal/types.js';

const ok = (text: string): HandResult => ({ status: 'ok', text, truncated: false });
const use = (id: string, name = 'read') => ({ type: 'tool_use' as const, id, name, input: { path: 'a.ts' } });
const said = (text: string): SessionRecord => ({ type: 'reply', model: 'm', content: [{ type: 'text', text }] });
const prompt = (text: string): SessionRecord => ({ type: 'prompt', turn: 't', text });

describe('stp session on disk', () => {
  let root: string, env: NodeJS.ProcessEnv;
  const store = () => createSessionStore({ folder: join(root, 'repo'), env });
  const files = () => readdirSync(join(root, 'state'), { recursive: true }).map(String);
  const fileOf = (id: string) => join(root, 'state', files().find(name => name.endsWith(id + '.jsonl'))!);
  async function write(session: Session, ...records: SessionRecord[]) {
    for (const record of records) await session.append(record);
  }
  /** Leaves the session as a killed process does: no `end`, a lock that nobody holds. */
  async function crash(session: Session, tail = '') {
    const path = fileOf(session.id);
    await session.close();
    appendFileSync(path, tail);
    return path;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stp-session-'));
    mkdirSync(join(root, 'repo'));
    env = { HOME: root, XDG_STATE_HOME: join(root, 'state') };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('gives the conversation back after a normal end', async () => {
    const first = await store().open();
    await write(first, prompt('why?'), { type: 'reply', model: 'm', content: [use('a')] },
      { type: 'outcome', callId: 'a', name: 'read', result: ok('code') }, said('because'), { type: 'end', status: 'done' });
    const before = first.history();
    await first.close();
    const again = await store().open(first.id);
    expect(again.history()).toEqual(before);
    expect(before).toEqual([
      { role: 'user', content: 'why?' }, { role: 'assistant', model: 'm', content: [use('a')] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', is_error: false, content: 'code' }] },
      { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'because' }] }]);
    expect(again.lastModel()).toBe('m');
    expect(again.unknownEffects).toEqual([]);
    await again.close();
  });

  it('continues after a kill: the cut line is dropped, the unfinished effect is unknown, roles alternate', async () => {
    const first = await store().open();
    await write(first, prompt('fix it'), { type: 'reply', model: 'm', content: [use('a'), use('b', 'edit'), use('c')] },
      { type: 'outcome', callId: 'a', name: 'read', result: ok('code') }, { type: 'intent', callId: 'b', name: 'edit' });
    await crash(first, '{"type":"outcome","callId":"b"');
    const again = await store().open(first.id);
    expect(again.unknownEffects).toEqual([{ callId: 'b', name: 'edit' }]);
    const [, , results, last] = again.history();
    expect(results.content).toMatchObject([{ content: 'code', is_error: false },
      { content: expect.stringContaining('unknown'), is_error: true }, { content: expect.stringContaining('Not done'), is_error: true }]);
    expect(last).toMatchObject({ role: 'assistant', content: expect.stringContaining('stopped') });
    await write(again, prompt('go on'), said('done'), { type: 'end', status: 'done' });
    expect(again.history().map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    await again.close();
    const third = await store().open(first.id);
    expect(third.unknownEffects).toEqual([]);
    await third.close();
  });

  it('keeps unanswered failures in replay and tracks owner messages in list', async () => {
    const session = await store().open();
    await write(session, prompt('hello'), { type: 'end', status: 'failed', cause: 'No gateway.' });
    expect(session.history()).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '(This turn stopped before its answer. No gateway.)' },
    ]);
    await write(session, prompt('second'), said('welcome'), { type: 'end', status: 'done' },
      prompt('next'), said('latest'), { type: 'end', status: 'done' }, { type: 'compact', covered: 4, summary: 'greeting' });
    await session.close();
    const again = await store().open(session.id);
    expect(again.history().map(m => m.content)).toEqual([expect.stringContaining('greeting'), expect.any(String),
      'next', [{ type: 'text', text: 'latest' }]]);
    expect(again.turnCount?.()).toBe(3);
    await again.close();
    const empty = await store().open();
    await write(empty, { type: 'switch', model: 'm' });
    await empty.close();
    expect(await store().list()).toMatchObject([
      { id: empty.id, turns: 0, hasOwnerMessage: false },
      { id: session.id, turns: 3, hasOwnerMessage: true },
    ]);
  });

  it('replaces the covered messages with the summary, inside a turn too', async () => {
    const session = await store().open();
    await write(session, prompt('one'), said('1'), { type: 'end', status: 'done' }, prompt('two'), said('2'),
      { type: 'end', status: 'done' }, prompt('three'), { type: 'compact', summary: 'they counted', covered: 2 });
    const texts = () => session.history().map(m => typeof m.content === 'string' ? m.content : 'reply');
    expect(texts()).toEqual([expect.stringContaining('they counted'), expect.any(String), 'two', 'reply', 'three', expect.any(String)]);
    await write(session, { type: 'compact', summary: 'still counting', covered: 4 }, said('3'), { type: 'end', status: 'done' });
    expect(texts()).toEqual([expect.stringContaining('still counting'), expect.any(String), 'three', 'reply']);
    await session.close();
  });

  it('lists the sessions of this folder, latest first, without the empty ones', async () => {
    const first = await store().open();
    await write(first, prompt('  the\n first  question '), said('yes'), { type: 'end', status: 'done' });
    await first.close();
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = await store().open(), empty = await store().open();
    await write(second, prompt('second'));
    await empty.close();
    mkdirSync(join(root, 'other'));
    expect(await createSessionStore({ folder: join(root, 'other'), env }).list()).toEqual([]);
    expect(await store().list()).toMatchObject([
      { id: second.id, title: 'second', turns: 1, model: null, busy: true },
      { id: first.id, title: 'the first question', turns: 1, model: 'm', busy: false, folder: join(root, 'repo') }]);
    await second.close();
    expect(files().filter(name => name.includes(empty.id))).toEqual([]);
  });

  it('shows the hidden characters of a title', async () => {
    const session = await store().open();
    await write(session, prompt('say \u202eko\u001b[2J'));
    await session.close();
    expect((await store().list())[0]!.title).toBe('say <U+202E>ko<U+001B>[2J');
  });

  it('keeps what a conductor said, heard and was called, for a conductor only', async () => {
    const first = await store().open(undefined, true);
    await write(first, { type: 'address', instance: 'stp:one' }, { type: 'prompt', turn: 't', text: 'from a peer', origin: { from: 'messages', messages: [{ id: 'm1', from: 'codex:peer' }] } },
      { type: 'sent', to: 'codex:peer', text: 'yes' }, said('done'), { type: 'end', status: 'done' });
    await first.close();
    expect(await store().list()).toMatchObject([{ conductor: true, title: '(no words of the owner yet)' }]);
    await expect(store().open(first.id)).rejects.toThrow('is one of a conductor: start stp with --conductor');
    const again = await store().open(first.id, true);
    expect(again.exchanges()).toMatchObject([{ way: 'in', id: 'm1', peer: 'codex:peer' }, { way: 'out', peer: 'codex:peer' }]);
    expect(again.exchanges()[1]!.at).toBeGreaterThan(Date.now() - 60_000);
    expect(again.addresses()).toMatchObject([{ instance: 'stp:one' }]);
    await again.close();
  });

  it('keeps the work of one hour of the conductors of the folder, in a new conversation too', async () => {
    const work = (session: Session) => session.work().reduce((all, { turns, sent, tokens }) => [all[0]! + turns, all[1]! + sent, all[2]! + tokens], [0, 0, 0]);
    const [first, plain] = [await store().open(undefined, true), await store().open()];
    await write(first, prompt('one'), { type: 'spent', requests: 1, input: 0, output: 0 }, { type: 'spent', requests: 0, input: 700, output: 20 }, { type: 'sent', to: 'codex:peer', text: 'yes' });
    await write(plain, prompt('mine'));
    expect(work(first)).toEqual([1, 1, 720]);
    await expect(store().open(undefined, true)).rejects.toThrow('Another conductor works in this folder');
    await first.close();
    const second = await store().open(undefined, true);
    await write(second, prompt('two'));
    expect(work(second)).toEqual([2, 1, 720]);
    for (const session of [second, plain]) await session.close();
    const file = fileOf(first.id);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(/"at":"\d{4}/g, '"at":"2020'));
    const again = await store().open(second.id, true);
    expect(work(again)).toEqual([1, 0, 0]);
    writeFileSync(file, 'not a record\n');
    expect(() => again.work()).toThrow(/budget of this hour is not known: .*damaged at line 1/);
    utimesSync(file, 1, 1);
    expect(work(again)).toEqual([1, 0, 0]);
    await again.close();
  });

  it('has one writer', async () => {
    const session = await store().open();
    await write(session, prompt('x'));
    await expect(store().open(session.id)).rejects.toThrow('open in another stp');
    await session.close();
    await (await store().open(session.id)).close();
  });

  it('takes over the lock of a dead process', async context => {
    // Only the file systems that the lock module accepts. The container mounts the sources from one of them.
    if (existsSync('/source/packages')) mkdirSync('/source/tmp', { recursive: true });
    const base = [tmpdir(), '/source/tmp'].find(dir => existsSync(dir)
      && [0xef53, 0x58465342, 0x9123683e, 0xf2f52010].includes(statfsSync(dir).type >>> 0));
    if (!base) return context.skip();
    const place = mkdtempSync(join(base, 'stp-lock-'));
    try {
      const local = createSessionStore({ folder: place, env: { HOME: place } });
      const session = await local.open();
      await write(session, prompt('x'));
      await session.close();
      const name = readdirSync(place, { recursive: true }).map(String).find(file => file.endsWith('.jsonl'))!;
      const { pid } = spawnSync('true');
      writeFileSync(join(place, name + '.lock'), JSON.stringify({ pid, hostname: hostname(), startedAt: new Date().toISOString() }), { mode: 0o600 });
      expect(await local.list()).toMatchObject([{ busy: false }]);
      await (await local.open(session.id)).close();
    } finally { rmSync(place, { recursive: true, force: true }); }
  });

  it('is private and holds no known secret form', async () => {
    const session = await store().open(), path = fileOf(session.id);
    const token = 'ghp_' + 'a1B2'.repeat(8);
    await write(session, prompt(`use ${token}`), { type: 'reply', model: 'm', content: [
      { type: 'thinking', thinking: '', signature: token }, { ...use('a'), input: { command: `x ${token}` } }] },
      { type: 'outcome', callId: 'a', name: 'read', result: ok('-----BEGIN RSA ' + 'PRIVATE KEY-----\nabcdef') });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    const raw = readFileSync(path, 'utf8');
    expect(raw.split(token)).toHaveLength(2); // the signature must go back unchanged
    expect(raw).not.toContain('abcdef');
    expect(JSON.stringify(session.history()[0])).not.toContain(token);
    await session.close();
  });

  it('opens in a state folder shared with the group, as other programs create it, and refuses one open to all', async () => {
    const shared = join(root, 'state', 'sentropic');
    mkdirSync(shared, { recursive: true });
    chmodSync(shared, 0o775);
    const session = await store().open();
    expect(statSync(join(shared, 'stp')).mode & 0o777).toBe(0o700);
    await session.close();
    chmodSync(shared, 0o777);
    expect(store).toThrow('Unsafe session folder');
    chmodSync(shared, 0o775);
    chmodSync(join(shared, 'stp'), 0o750);
    expect(store).toThrow('Unsafe session folder');
  });

  it('refuses a damaged, linked, open to others, unknown or badly named file, and changes none', async () => {
    const session = await store().open();
    await write(session, prompt('x'), said('y'), { type: 'end', status: 'done' });
    const path = await crash(session, 'not json\n' + JSON.stringify(prompt('later')) + '\n');
    const evidence = readFileSync(path);
    await expect(store().open(session.id)).rejects.toThrow('damaged at line 5');
    expect(await store().list()).toMatchObject([{ id: session.id, title: expect.stringContaining('damaged') }]);
    expect(readFileSync(path)).toEqual(evidence);
    chmodSync(path, 0o644);
    await expect(store().open(session.id)).rejects.toThrow('Unsafe session file');
    symlinkSync(path, join(dirname(path), 'link.jsonl'));
    await expect(store().open('link')).rejects.toThrow();
    await expect(store().open('absent')).rejects.toThrow('No session absent');
    await expect(store().open('../x')).rejects.toThrow('Invalid session name');
  });

  it('refuses a record that is too large and accepts the next one', async () => {
    const session = await store().open();
    await expect(session.append(prompt('é'.repeat(2 ** 20)))).rejects.toThrow('full');
    await write(session, prompt('small'));
    expect(session.history()[0].content).toBe('small');
    await session.close();
    await expect(session.append(prompt('late'))).rejects.toThrow('closed');
  });
});
