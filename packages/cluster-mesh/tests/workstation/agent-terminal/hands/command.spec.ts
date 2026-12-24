import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORKSTATION_POLICY } from '../../../../src/workstation/lane-pilot/policy.js';
import { createClosedSpace } from '../../../../src/workstation/agent-terminal/hands/closed-space.js';
import { createCommandHand } from '../../../../src/workstation/agent-terminal/hands/command.js';
import { openFolder } from '../../../../src/workstation/agent-terminal/hands/folder.js';
import { livingOf, statOf } from '../../../../src/workstation/agent-terminal/hands/process.js';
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

  it('names, before a command outside, what closed commands changed and what it may start', async () => {
    const { run, root } = setup({ 'Makefile': 'all:\n', 'package.json': '{}', 'deploy/x.sh': '', 'old/y': '' }), away = { command: 'true', outside: true };
    const ask = async (): Promise<string> => (await run.preview(away)).detail ?? '';
    const closed = (command: string) => call(run, { command });
    await new Promise((done) => { setTimeout(done, 60); });
    expect(await ask()).toBe('120 s at most');
    await closed('touch notes.txt');
    expect(await ask()).toBe('120 s at most');
    await closed('echo >> Makefile; touch -d 2001-01-01 Makefile; echo > compose.dev.yml; mv old scripts; printf x > "$(printf "a\\nb.mk")"; ln -s notes.txt l.sh');
    const named = 'Changed since a closed command ran, and this command may start them: Makefile, a<U+000A>b.mk, compose.dev.yml, l.sh, scripts/.';
    expect(await ask()).toBe(`120 s at most\n${named}`);
    expect((await run.run(away, { ...outside, allow: false }, never())).status).toBe('error');
    expect(await ask()).toContain(named);
    expect((await run.run(away, outside, never())).status).toBe('ok');
    expect(await ask()).toBe('120 s at most');
    await new Promise((done) => { setTimeout(done, 60); });
    await closed('for i in $(seq 14); do touch $i.sh; done');
    expect(await ask()).toMatch(/: 1\.sh, 10\.sh.* and 2 more\.$/);
  });

  it('says it when the changes cannot be listed', async () => {
    const { root, home } = scratch(), folder = openFolder(root, home);
    const end = { how: 'ended', code: 0, dropped: 0, output: '', raw: () => Buffer.alloc(0), left: 0, followed: true, entered: true, notes: [], covered: [] } as const;
    const run = createCommandHand(folder, { closedSpace: { run: async () => end, missing: async () => null, changed: async () => null } });
    await call(run, { command: 'true' });
    expect((await run.preview({ command: 'true', outside: true })).detail).toContain('could not be listed: check the Makefile');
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

  it('gives its answer once the first process of the closed space is dead, wherever it is', async () => {
    const { base, root, home } = scratch({}), folder = openFolder(root, home), first = join(base, 'first'), env = { ...process.env, HOME: home };
    const { bwrap } = fakeBwrap(base, true, `setsid sleep 65 3>&- >/dev/null 2>&1 & first=$!; echo $first > '${first}'`);
    const run = createCommandHand(folder, { closedSpace: createClosedSpace(folder, { bwrap, home, env, policy: DEFAULT_WORKSTATION_POLICY }), env, logs: join(base, 'logs') });
    for (const command of ['sleep 60', 'echo done']) {
      const stop = new AbortController(), args = { command };
      await run.preview(args);
      const done = run.run(args, yes, stop.signal);
      if (command === 'sleep 60') {
        await until(() => pidsIn(first).length === 1);
        setTimeout(() => stop.abort(), 100);
      }
      expect((await done).text).not.toContain('could not be stopped');
      expect(pidsIn(first).filter(alive)).toEqual([]);
      rmSync(first);
    }
  });

  it('counts a process once, and leaves out one that took the number of a dead one', async () => {
    const child = spawn('sleep', ['67'], { detached: true, stdio: 'ignore' }), pid = child.pid!, { start } = statOf(pid)!;
    try {
      expect(livingOf('none', { pid, start }, { pid, start })).toEqual([pid]);
      expect(livingOf('none', { pid, start }, null, [pid])).toEqual([pid]);
      // The session and the first process of the command had this number before.
      expect(livingOf('none', { pid, start: `${start}0` }, { pid, start: `${start}0` })).toEqual([]);
    } finally { child.kill('SIGKILL'); }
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
    expect(text).toContain('A container or a service that this command started may still run.');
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

  it('asks politely first outside, so that docker can stop its container', async () => {
    const { run, root } = setup(), stop = new AbortController(), args = { command: 'trap "echo bye; exit 9" TERM; touch ready; while :; do sleep 0.05; done', outside: true };
    await run.preview(args);
    const done = run.run(args, outside, stop.signal);
    await until(() => existsSync(join(root, 'ready')));
    stop.abort();
    expect((await done).text).toContain('bye');
  });

  it('ends a process left behind by a finished command', async () => {
    const { run, root } = setup();
    const done = await call(run, { command: 'setsid sleep 65 & echo $! > pids; echo done', outside: true }, outside);
    // Said after a normal end too.
    expect(done).toMatchObject({ status: 'ok', text: expect.stringMatching(/^Exit code 0\.\nA container or a service that this command started may still run\.\n[\s\S]*done$/) });
    expect(pidsIn(join(root, 'pids')).filter(alive)).toEqual([]);
  });

  it('stops at the time limit', async () => {
    const { run } = setup(), start = Date.now();
    expect(await call(run, { command: 'echo before; sleep 60', seconds: 1 })).toMatchObject({ status: 'interrupted', text: expect.stringMatching(/^Stopped after 1 seconds\.[^]*before$/) });
    expect(Date.now() - start).toBeLessThan(3500);
  });

  it('gives 64 KiB to the model and the rest in a private file, masked', async () => {
    const { run, logs } = setup(), key = `AKIA${'A1B2C3D4E5F6G7H8'}`;
    const done = await call(run, { command: `echo first; seq 9000 | sed 's/.*/line & of the output/'; echo ${key}; echo last` });
    expect(done).toMatchObject({ status: 'ok', truncated: true });
    expect(Buffer.byteLength(done.text)).toBeLessThanOrEqual(65_536);
    expect(done.text).toMatch(/^Exit code 0\.\nfirst\n[^]*output cut here[^]*\[masked\]\nlast$/);
    const log = readFileSync(done.logFile!, 'utf8');
    expect(log).toContain('line 4500 of the output');
    expect(log).not.toContain(key);
    expect(statSync(done.logFile!).mode & 0o777).toBe(0o600);
    expect(statSync(logs).mode & 0o777).toBe(0o700);
    expect(readdirSync(logs)).toHaveLength(1);
  });

  it('survives an endless output', async () => {
    const { run } = setup(), done = await call(run, { command: 'yes 0123456789', seconds: 2 });
    expect(done).toMatchObject({ status: 'interrupted', truncated: true });
    expect(done.text).toContain('Stopped after 2 seconds');
    expect(Buffer.byteLength(done.text)).toBeLessThanOrEqual(65_536);
    expect(statSync(done.logFile!).size).toBeLessThan(9 * 1024 * 1024);
  });
});
