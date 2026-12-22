import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readTrackSlice } from '../../src/memory-host/track-slice.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
/** A stand-in `track` command: a shell script in its own temporary folder. */
const fakeTrack = (script: string) => {
  const cwd = mkdtempSync(join(tmpdir(), 'track-slice-'));
  dirs.push(cwd);
  const command = join(cwd, 'track');
  writeFileSync(command, `#!/bin/sh\necho "$PWD $@" >> "$0.calls"\n${script}\n`);
  chmodSync(command, 0o755);
  return { cwd, command, workspace: 'demo', calls: () => (existsSync(`${command}.calls`) ? readFileSync(`${command}.calls`, 'utf8').trim().split('\n').sort() : []) };
};
const answer = (items: unknown, decisions: unknown = []) =>
  `if [ "$1" = query ]; then cat <<'E'\n${JSON.stringify(items)}\nE\nelse cat <<'E'\n${JSON.stringify(decisions)}\nE\nfi`;
const item = (id: string, title: string, realization?: string, bucket = 'TO-DO') => ({ id, title, realization, bucket, workspace: 'demo' });

describe('track slice', () => {
  it('should keep the objectives that are neither done nor cancelled, awaited and started first', async () => {
    const track = fakeTrack(answer([item('1', 'OBJ-A: a', 'to-do'), item('2', 'a plain item', 'in-progress'), item('3', 'OBJ-B: b', 'done', 'DONE'),
      item('4', 'OBJ-C: c', 'cancelled', 'DROPPED'), item('5', 'OBJ-D: d', 'in-progress'), item('6', 'OBJ-E: e', 'in-progress', 'AWAITED')]));
    expect((await readTrackSlice(track)).objectives).toEqual({ state: 'read', value: [
      { id: '6', title: 'OBJ-E: e', state: 'in-progress', awaited: true }, { id: '5', title: 'OBJ-D: d', state: 'in-progress', awaited: false },
      { id: '1', title: 'OBJ-A: a', state: 'to-do', awaited: false }] });
    expect(track.calls()).toEqual([`${track.cwd} decision ls --workspace demo --outcome pending --format json`, `${track.cwd} query --workspace demo --format json`]);
  });

  it('should list the pending decisions newest first', async () => {
    const track = fakeTrack(answer([item('1', 'x', 'to-do')], [{ id: '01A', title: 'old', outcome: 'pending' }, { id: '01B', title: 'new', outcome: 'pending' },
      { id: '01C', title: 'taken', outcome: 'go' }]));
    expect(await readTrackSlice(track)).toEqual({ objectives: { state: 'read', value: [] },
      decisions: { state: 'read', value: [{ id: '01B', title: 'new', state: 'pending' }, { id: '01A', title: 'old', state: 'pending' }] } });
  });

  it('should say unknown for a state Track does not give', async () => {
    const track = fakeTrack(answer([item('1', 'OBJ-A: a')]));
    expect((await readTrackSlice(track)).objectives).toEqual({ state: 'read', value: [{ id: '1', title: 'OBJ-A: a', state: 'unknown', awaited: false }] });
  });

  it('should never read an absent journal as "nothing open"', async () => {
    const unresolved = fakeTrack('echo "track: no .track resolved from $PWD. Serving an empty view." >&2; echo "[]"');
    const unknown = { state: 'unknown', reason: 'not_found' };
    expect(await readTrackSlice(unresolved)).toEqual({ objectives: unknown, decisions: unknown });
    const empty = { state: 'unknown', reason: 'empty_view' };
    expect(await readTrackSlice(fakeTrack(answer([])))).toEqual({ objectives: empty, decisions: empty });
  });

  it('should give up in time, even when a child keeps the pipe open', async () => {
    const started = Date.now();
    const unknown = { state: 'unknown', reason: 'timeout' };
    expect(await readTrackSlice({ ...fakeTrack('sleep 30'), timeoutMs: 200 })).toEqual({ objectives: unknown, decisions: unknown });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('should wait 800 ms at most, whatever the host asks, and leave no process behind', async () => {
    const track = fakeTrack('sleep 30 &\necho $! >> "$0.pids"\nwait');
    const started = Date.now();
    expect((await readTrackSlice({ ...track, timeoutMs: 60_000 })).objectives).toEqual({ state: 'unknown', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3_000);
    const pids = readFileSync(`${track.command}.pids`, 'utf8').trim().split('\n').map(Number);
    expect(pids.length).toBeGreaterThan(0);
    await vi.waitFor(() => { for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH'); }, { timeout: 2_000 });
  });

  it('should leave no process behind after a success either', async () => {
    const track = fakeTrack(`sleep 30 >/dev/null 2>&1 &\necho $! >> "$0.pids"\n${answer([item('1', 'OBJ-A: a', 'to-do')])}`);
    expect((await readTrackSlice(track)).objectives.state).toBe('read');
    const pids = readFileSync(`${track.command}.pids`, 'utf8').trim().split('\n').map(Number);
    expect(pids).toHaveLength(2);
    await vi.waitFor(() => { for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH'); }, { timeout: 2_000 });
  });

  it('should drop the rows of another workspace', async () => {
    const other = { ...item('2', 'OBJ-B: client', 'in-progress'), workspace: 'client' };
    const track = fakeTrack(answer([item('1', 'OBJ-A: a', 'to-do'), other], [{ id: '01A', title: 'theirs', outcome: 'pending', workspace: 'client' }]));
    expect(await readTrackSlice(track)).toEqual({ decisions: { state: 'read', value: [] },
      objectives: { state: 'read', value: [{ id: '1', title: 'OBJ-A: a', state: 'to-do', awaited: false }] } });
    const empty = { state: 'unknown', reason: 'empty_view' };
    expect(await readTrackSlice(fakeTrack(answer([other])))).toEqual({ objectives: empty, decisions: empty });
  });

  it('should report a missing command, a failure and an unreadable answer without their text', async () => {
    const reason = async (track: Parameters<typeof readTrackSlice>[0]) => {
      const { objectives } = await readTrackSlice(track);
      return objectives.state === 'unknown' ? objectives.reason : objectives.state;
    };
    expect(await reason({ ...fakeTrack(''), command: '/nonexistent/track' })).toBe('command_missing');
    expect(await reason(fakeTrack('echo secret >&2; exit 3'))).toBe('failed');
    expect(await reason(fakeTrack('echo "not json"'))).toBe('invalid_output');
    expect(await reason(fakeTrack('echo "{}"'))).toBe('invalid_output');
  });

  it('should pass neither a store override nor a writer token to the command', async () => {
    const track = fakeTrack('env > "$0.env"; echo "[]"');
    await readTrackSlice({ ...track, env: { PATH: process.env.PATH, HOME: track.cwd, TRACK_DIR: '/elsewhere', TRACK_WRITER_TOKEN: 'token', OTHER_SECRET: 'x' } });
    const env = readFileSync(`${track.command}.env`, 'utf8');
    expect(env).toContain(`HOME=${track.cwd}`);
    expect(env).not.toMatch(/TRACK_|OTHER_SECRET/);
  });
});
