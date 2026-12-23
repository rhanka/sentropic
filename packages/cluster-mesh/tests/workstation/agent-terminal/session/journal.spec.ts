import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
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

  it('keeps a turn that failed before any answer', async () => {
    const session = await store().open();
    await write(session, prompt('hello'), { type: 'end', status: 'failed', cause: 'No gateway.' });
    expect(session.history()).toMatchObject([{ role: 'user', content: 'hello' },
      { role: 'assistant', content: expect.stringContaining('No gateway.') }]);
    await session.close();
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
});
