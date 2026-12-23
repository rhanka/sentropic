import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORKSTATION_POLICY } from '../../../../src/workstation/lane-pilot/policy.js';
import { createClosedSpace } from '../../../../src/workstation/agent-terminal/hands/closed-space.js';
import { createCommandHand } from '../../../../src/workstation/agent-terminal/hands/command.js';
import { openFolder } from '../../../../src/workstation/agent-terminal/hands/folder.js';
import type { Verdict } from '../../../../src/workstation/agent-terminal/types.js';
import { call, cleanScratch, fakeBwrap, never, scratch, yes } from './scratch.js';

afterEach(cleanScratch);

const outside: Verdict = { allow: true, space: 'outside', network: true, gitWrite: true };

const setup = (files: Record<string, string> = {}, bwrapPath?: string) => {
  const { base, root, home } = scratch(files), folder = openFolder(root, home), { bwrap, argsFile } = fakeBwrap(base);
  const env = { ...process.env, HOME: home, SOME_TOKEN: 'secret-value' }, logs = join(base, 'logs');
  const closedSpace = createClosedSpace(folder, { bwrap: bwrapPath ?? bwrap, home, env, policy: DEFAULT_WORKSTATION_POLICY });
  return { base, root, home, logs, argsFile, run: createCommandHand(folder, { closedSpace, env, logs }) };
};

const alive = (pid: number): boolean => {
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'latin1')); } catch { return false; }
};
const pidsIn = (path: string): number[] => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(Number) : []);
const until = async (test: () => boolean): Promise<void> => { while (!test()) await new Promise((done) => { setTimeout(done, 20); }); };

describe('stp hands: commands', () => {
  it('shows the exact text, then runs the same text', async () => {
    const { run, argsFile } = setup(), command = 'printf "%s\\n" "$0" \'a  b\' "é"  # \u202e end\nprintf two';
    const preview = await run.preview({ command });
    expect(preview).toMatchObject({ verb: 'run', asks: 'command', target: command, space: 'closed', network: false, gitWrite: false, detail: '120 s at most, 1 hidden characters' });
    const done = await run.run({ command }, yes, never());
    expect(done).toMatchObject({ status: 'ok', text: 'Exit code 0.\n/bin/bash\na  b\né\ntwo', truncated: false });
    expect(readFileSync(argsFile, 'utf8').endsWith(`--\n/bin/bash\n--noprofile\n--norc\n-c\n${command}\n`)).toBe(true);
  });

  it('refuses more than 2,000 characters, an empty or an invalid text', async () => {
    const { run } = setup();
    expect((await run.preview({ command: `true ${'x'.repeat(1995)}` })).refusal).toBeUndefined();
    expect((await run.preview({ command: `true ${'x'.repeat(1996)}` })).refusal).toContain('2000 characters at most');
    expect((await run.preview({ command: `true ${'x'.repeat(1996)}`, outside: true })).refusal).toContain('2000 characters at most');
    expect((await run.preview({ command: ' \n' })).refusal).toContain('empty');
    expect((await run.preview({ command: 'a\0b' })).refusal).toContain('not a valid text');
    expect((await run.preview({ command: 'true', seconds: 601 })).refusal).toContain('between 1 and 600');
  });

  it('runs only what was shown, once, with the grant that was asked', async () => {
    const { run, root } = setup(), shown = { command: 'printf x >> made' }, count = () => (existsSync(join(root, 'made')) ? readFileSync(join(root, 'made'), 'utf8').length : 0);
    expect((await run.run(shown, yes, never())).text).toContain('was not shown');
    await run.preview(shown);
    expect((await run.run({ command: 'printf y >> made' }, yes, never())).text).toContain('was not shown');
    expect((await run.run({ ...shown, network: true }, yes, never())).text).toContain('was not shown');
    expect((await run.run(shown, { ...yes, allow: false }, never())).text).toContain('Refused by the owner');
    expect(count()).toBe(0);
    for (const verdict of [outside, { ...yes, network: true }, { ...yes, gitWrite: true }]) {
      await run.preview(shown);
      expect((await run.run(shown, verdict, never())).text).toContain('not the one that was asked');
    }
    const more = { command: 'printf x >> made', network: true, git_write: true }, away = { command: 'printf x >> made', outside: true };
    await run.preview(more);
    expect((await run.run(more, outside, never())).text).toContain('not the one that was asked');
    await run.preview(away);
    expect((await run.run(away, { ...outside, space: 'closed' }, never())).text).toContain('not the one that was asked');
    expect(count()).toBe(0);
    await run.preview(shown);
    expect(await run.run(shown, yes, never())).toMatchObject({ status: 'ok' });
    expect((await run.run(shown, yes, never())).text).toContain('was not shown');
    expect(count()).toBe(1);
  });

  it('refuses a command when the closed space is missing, and never runs it another way', async () => {
    for (const bwrap of ['/nowhere/bwrap', '/bin/false', '/bin/true']) {
      const { run, root } = setup({}, bwrap), args = { command: 'printf x > made' }, preview = await run.preview(args);
      expect(preview.refusal, bwrap).toContain('commands are refused: the closed space does not start');
      expect(await run.run(args, yes, never())).toMatchObject({ status: 'error' });
      expect(existsSync(join(root, 'made'))).toBe(false);
    }
  });

  it('refuses when the closed space stops working after the question', async () => {
    const { run, base, root } = setup(), args = { command: 'printf x > made' };
    expect((await run.preview(args)).refusal).toBeUndefined();
    writeFileSync(join(base, 'bwrap'), '#!/bin/sh\necho "bwrap: no permission" >&2\nexit 1\n');
    const done = await run.run(args, yes, never());
    expect(done).toMatchObject({ status: 'error', text: expect.stringContaining('The command did not run') });
    expect(existsSync(join(root, 'made'))).toBe(false);
  });

  it('gives the exit code, no input, no terminal and no secret variable', async () => {
    const { run, home } = setup();
    expect(await call(run, { command: 'cat; printf "%s" "$SOME_TOKEN|$HOME|$TERM"; exit 3' })).toMatchObject({ status: 'error', text: `Exit code 3.\n|${home}|dumb` });
    expect((await call(run, { command: 'true < /dev/tty' })).status).toBe('error');
  });

  it('stops within 2 seconds and leaves no process, in the closed space', async () => {
    const { run, root } = setup(), stop = new AbortController(), args = { command: 'trap "" TERM INT; sleep 60 & echo $! > pids; echo $$ >> pids; wait' };
    await run.preview(args);
    const done = run.run(args, yes, stop.signal);
    await until(() => pidsIn(join(root, 'pids')).length === 2);
    const start = Date.now();
    stop.abort();
    expect(await done).toMatchObject({ status: 'interrupted', text: expect.stringContaining('Stopped by the owner. Its effects are unknown.') });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(pidsIn(join(root, 'pids')).filter(alive)).toEqual([]);
  });

  it('stops within 2 seconds and leaves no process, outside, whatever the processes do to stay', async () => {
    const { run, root } = setup(), stop = new AbortController();
    const command = ['trap "" TERM INT', 'sleep 61 & echo $! >> pids', 'setsid sleep 62 & echo $! >> pids', 'env -i sleep 63 & echo $! >> pids',
      '(setsid sh -c "trap \\"\\" TERM; echo \\$\\$ >> pids; sleep 64; true" &)', 'echo $$ >> pids', 'wait'].join('\n');
    await run.preview({ command, outside: true });
    const done = run.run({ command, outside: true }, outside, stop.signal);
    await until(() => pidsIn(join(root, 'pids')).length === 5);
    const start = Date.now();
    stop.abort();
    const { status, text } = await done;
    expect(status).toBe('interrupted');
    expect(text).toContain('A container started by this command may still run.');
    expect(Date.now() - start).toBeLessThan(2000);
    expect(pidsIn(join(root, 'pids')).filter(alive)).toEqual([]);
  });

  it('stops a process that stays after its parent and hides its origin', async () => {
    const { run, root } = setup(), stop = new AbortController();
    const args = { command: 'env -i /bin/sh -c \'trap "" TERM; echo $$ > pids; sleep 66; true\' & wait', outside: true };
    await run.preview(args);
    const done = run.run(args, outside, stop.signal);
    await until(() => pidsIn(join(root, 'pids')).length === 1);
    stop.abort();
    expect((await done).status).toBe('interrupted');
    expect(pidsIn(join(root, 'pids')).filter(alive)).toEqual([]);
  });
});
