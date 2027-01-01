/** What a phone reads: the sessions it may choose, and only numbers for the others. */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PHONE_MAX_BYTES } from '../../src/trunk/index.js';
import { resolveExclusionsDir, setSessionExcluded } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { KEPT_FOLDERS_FILENAME } from '../../src/workstation/local/h2a/runtime/remote-agent/share-all.js';
import { clearShareOptIn, shareStoreStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { presenceCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { named, phoneDesk, sid, terminal } from './fixtures/phone-desk.js';

type Desk = Awaited<ReturnType<typeof phoneDesk>>;
const exclude = ({ box }: Desk, id: string) => { expect(setSessionExcluded(id, box).ok).toBe(true); };
function keep({ box }: Desk, text: string) {
  mkdirSync(resolveExclusionsDir(box), { recursive: true, mode: 0o700 });
  writeFileSync(join(resolveExclusionsDir(box), KEPT_FOLDERS_FILENAME), text, { mode: 0o600 });
}

describe('the list', () => {
  it('counts what stays here and names nothing of it', async () => {
    const desk = await phoneDesk(['a', 'claude-c', 'no', 'alias', 'revoked', 'twice', 'off', 'a.h2a', 'bad gen', 'lost']);
    const { box, state } = desk;
    state.rows.push(terminal('twice', { socketPath: '/b' }), terminal('gone', { status: 'exited' }));
    state.rows.find(row => row.id === 'bad gen')!.generation = 'a b';
    state.presences = [named('a', 'Atlas'), named('claude-c', '/home/someone/secret'), named('alias', 'hidden')];
    state.revoked.add('revoked');
    exclude(desk, sid('no'));
    exclude(desk, presenceCatalogueSid('p-alias'));
    expect(clearShareOptIn(sid('off'), box).ok).toBe(true);
    await desk.authorize();
    const value = await desk.list();
    expect(value.rows.map(row => row[0])).toEqual(['a', 'claude-c', 'off', 'lost'].map(sid).sort());
    const row = (id: string) => value.rows.find(item => item[0] === sid(id))!;
    expect(row('a')).toEqual([sid('a'), 'g-a', 'i-a', 'codex', 'terminal', true, 'Atlas']);
    expect(row('claude-c').slice(3, 6)).toEqual(['claude', 'conversation', true]);
    expect(row('claude-c')[6]).toBe(`Session ${value.rows.indexOf(row('claude-c')) + 1}`);
    expect(row('off')[5]).toBe(false);
    expect(value).toMatchObject({ kept: 0, excluded: 2, other: 3 });
    expect(value.stamp).toBe(createHash('sha256').update(shareStoreStamp(box)).digest('hex'));
    expect(shareStoreStamp(box)).not.toBe('absent');
    for (const secret of ['someone', 'hidden', box.base, 'transcript']) expect(JSON.stringify(value)).not.toContain(secret);
  });

  it.each(['src/app', '~/work', 'C:\\work', 'a', ' '])('never shows %j as a name', async name => {
    const desk = await phoneDesk(['a']);
    desk.state.presences = [named('a', name)];
    await desk.authorize();
    expect((await desk.list()).rows[0]![6]).toBe('Session 1');
  });

  it('counts the sessions of a kept folder, and one whose folder is unknown', async () => {
    const desk = await phoneDesk(['a', 'b']);
    desk.state.rows[1] = terminal('b', { pid: undefined });
    await desk.authorize();
    keep(desk, `${process.cwd()}\n`);
    expect(await desk.list()).toMatchObject({ rows: [], kept: 2, excluded: 0, other: 0 });
    keep(desk, 'damaged\n');
    expect(await desk.first.ask('list', {})).toEqual({ op: 'list', code: 'unavailable' });
  });

  it('sends the conversations that fit first, sorted by session, and counts the others', async () => {
    const wide = (id: string) => terminal(id, { generation: 'g'.repeat(64), incarnation: `${id}-${'i'.repeat(50)}` });
    const desk = await phoneDesk([]);
    desk.state.rows = Array.from({ length: 80 }, (_, i) => wide(i % 4 ? `t${i}` : `claude-${i}`));
    await desk.authorize();
    const { rows, other } = await desk.list();
    const body = { body: { op: 'list', value: await desk.list() }, ch: 0, q: 'q'.repeat(36), s: Number.MAX_SAFE_INTEGER, t: 'x-phone-result', v: 1 };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(PHONE_MAX_BYTES);
    expect(rows.length + other).toBe(80);
    expect(rows.filter(row => row[4] === 'conversation')).toHaveLength(20);
    expect(rows.map(row => row[0])).toEqual(rows.map(row => row[0]).sort());
    const all = desk.state.rows.filter(row => row.cliHost === 'codex').map(row => sid(row.id)).sort();
    expect(rows.filter(row => row[4] === 'terminal').map(row => row[0])).toEqual(all.slice(0, rows.length - 20));
  });
});
