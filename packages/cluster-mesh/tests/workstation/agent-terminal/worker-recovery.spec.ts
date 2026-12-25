import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reapOrphanedLanes } from '../../../src/workstation/lane-pilot/index.js';
import { runCli, stdinPeer } from '../../../src/workstation/lane-pilot/cli.js';
import * as worktrees from '../../../src/workstation/lane-pilot/worktree.js';
import * as engines from '../../../src/workstation/agent-terminal/engines/index.js';
import { fixture } from './worker-fixture.js';

const [spawn, stdin] = vi.hoisted(() => [vi.fn(), vi.fn()]);
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawnSync: spawn }));
vi.mock('node:tty', () => ({ isatty: () => false }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readSync: (fd: number, ...args: [Buffer, number, number, null]) =>
    fd === 0 ? stdin(...args) : fs.readSync(fd, ...args) };
});

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(() => f.clean());

const args = ['--profile', 'stp', '--name', 'job', '--worktree', '/lane', '--repo-root', '/repo',
  '--max-turns', '2', '--max-tokens', '100', '--max-duration-ms', '50', '--model', 'demo'];
it('stops reading after the first excess byte on either hop', async () => {
  for (const cmd of ['run', '_stp']) {
    stdin.mockReset().mockImplementation((_b, _offset, length) => Math.min(length, 65536));
    expect(await runCli([cmd, ...args])).toBe(2);
    expect(stdin.mock.calls.map(call => call[2])).toEqual([65537, 1]);
  }
});

it('passes only the brief on stdin and refuses unavailable peer credentials', async () => {
  stdin.mockReset().mockImplementationOnce(buffer => buffer.write('private text')).mockReturnValueOnce(0);
  spawn.mockReturnValueOnce({ status: 0 });
  expect(await runCli(['run', ...args])).toBe(0);
  const [, argv, opts] = spawn.mock.calls[0];
  expect(JSON.stringify(argv)).not.toContain('private text');
  expect(opts.input.toString()).toBe('private text');
  spawn.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0, stdout: '123 42 42' });
  expect(stdinPeer(0)).toBeUndefined();
  expect(stdinPeer(0)).toEqual({ pid: 123, uid: 42, gid: 42 });
});

it('returns only the result of a fixed Git read with no inherited configuration', async () => {
  vi.spyOn(engines, 'engineFor').mockReturnValue(async turn => {
    turn.receipt.observed = turn.model.id;
    Object.assign(turn.receipt.usage, { input: 2, output: 10 });
    spawn.mockReturnValueOnce({ status: 0, stdout: Buffer.from('## branch\0') });
    return (await turn.invoke('git', { form: 'status' }, turn.signal)).text;
  });
  expect((await f.run({ model: 'claude-fixture' })).state).toBe('done');
  const [file, argv, options] = spawn.mock.calls.at(-1)!;
  expect(file).toBe('/usr/bin/git');
  expect(argv).toContain('status');
  expect(options.env.GIT_DIR).toBe('/git');
  expect(options.env.HOME).toBeUndefined();
  expect(f.pane()).toContain('## branch');
});

it('does not request a patch for a deleted, masked path', async () => {
  vi.spyOn(engines, 'engineFor').mockReturnValue(async turn => {
    turn.receipt.observed = turn.model.id;
    Object.assign(turn.receipt.usage, { input: 2, output: 10 });
    spawn.mockReturnValueOnce({ status: 0, stdout: Buffer.from('.h2a/private.txt\0') });
    return (await turn.invoke('git', { form: 'diff', revision: 'HEAD~1' }, turn.signal)).text;
  });
  expect((await f.run({ model: 'claude-fixture' })).state).toBe('done');
  expect(f.pane()).toContain('1 files left out');
  expect(spawn.mock.calls.at(-1)![1]).toContain('--name-only');
});

it('retains the first refusal even if the worktree lock later becomes free', async () => {
  const lock = vi.spyOn(worktrees, 'acquireExternalWorktreeLock').mockReturnValueOnce({
    ok: false, code: 'lane-worktree-occupied', reason: 'occupied' });
  const first = await f.run();
  expect(first.code).toBe('lane-worktree-occupied');
  expect(await f.run()).toEqual(first);
  expect(lock).toHaveBeenCalledTimes(1);
  expect(f.launch).not.toHaveBeenCalled();
});

it('refuses a damaged claim and still finds the saved receipt', async () => {
  const first = await f.run();
  writeFileSync(f.stateDir + '/jobs/job.json', '{');
  expect((await f.run()).code).toBe('lane-job-invalid');
  expect(await f.pilot.readLaneStatus({ laneName: 'job' })).toEqual(first);
  expect(f.launch).toHaveBeenCalledTimes(1);
});

it('dates a completed replay in both languages without launching or calling again', async () => {
  const first = await f.run();
  const { finishedAt } = JSON.parse(readFileSync(first.resultPath.replace('.result.', '.lane.'), 'utf8'));
  expect(f.pane()).not.toContain('déjà terminé');
  expect(await f.run()).toEqual(first);
  expect(f.pane()).toContain('[stp · job] Travail déjà terminé le ' + finishedAt);
  vi.stubEnv('LC_ALL', 'en_US');
  expect(await f.run()).toEqual(first);
  expect(f.pane()).toContain('[stp · job] Job already completed on ' + finishedAt);
  expect(f.launch).toHaveBeenCalledTimes(1);
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('orders timestamps of different widths numerically', async () => {
  const first = await f.run();
  writeFileSync(f.stateDir + '/runs/9-old.result.json', JSON.stringify({ ...first, runId: '9-old' }));
  expect(await f.pilot.readLaneStatus({ laneName: 'job' })).toEqual(first);
});

it('recovers a dead supervisor without rerunning a job or inferring its model', async () => {
  const { runId, resultPath } = await f.run();
  const manifest = resultPath.replace('.result.', '.lane.');
  const record = JSON.parse(readFileSync(manifest, 'utf8'));
  unlinkSync(resultPath);
  unlinkSync(resultPath.replace('.result.json', '.done'));
  expect((await f.pilot.readLaneStatus({ laneName: 'job' }))?.reason).toContain('Answer exists');
  writeFileSync(manifest, JSON.stringify({ ...record, state: 'running' }));
  expect(reapOrphanedLanes(f.stateDir, { isPidAlive: () => false })).toEqual([runId]);
  const failed = await f.run();
  expect(failed.reason).toContain('Answer exists');
  expect(failed).toMatchObject({ runId, code: 'lane-supervisor-died', requestedModel: f.request.model,
    effectiveModel: '', retrySafe: false, state: 'failed' });
  expect(await f.pilot.readLaneStatus({ laneName: 'job' })).toEqual(failed);
  expect(f.launch).toHaveBeenCalledTimes(1);
});

it('does not publish the interactive fallback for an empty gateway answer', async () => {
  vi.stubEnv('LC_ALL', 'en_US');
  f.fetch.mockResolvedValueOnce(f.response(undefined, []));
  expect(await f.run()).toMatchObject({ state: 'failed', effectiveModel: f.request.model, reason: 'Empty model answer' });
  expect(f.pane()).toMatch(/Waiting for a slot[\s\S]*Turn 1\/3[\s\S]*Job failed/);
  expect(f.pane()).not.toContain('ended without a text');
});

it('refuses a call when daily room is too small', async () => {
  f.settings({ allowPaid: true, tokensPerDay: 1 });
  expect((await f.run()).state).toBe('failed');
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.pane()).toContain('tokensPerDay');
});

it.each([null, 'claude-other', 'claude-fixture'])('fails on missing or different native evidence or excess usage (%s)', async observed => {
  vi.spyOn(engines, 'engineFor').mockReturnValue(async turn => {
    turn.receipt.observed = observed;
    Object.assign(turn.receipt.usage, { input: 2, output: observed === turn.model.id ? 50000 : 100 });
    return 'unverified';
  });
  expect(await f.run({ model: 'claude-fixture' })).toMatchObject({
    state: 'failed', effectiveModel: observed ?? '', tokens: observed === 'claude-fixture' ? 50002 : 102 });
  expect(f.pane()).not.toContain('unverified');
});
