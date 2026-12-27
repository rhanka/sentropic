import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askCentral, centralDecision, messagingModule } from '../../src/workstation/local/messaging.js';
import { findProgram } from '../../src/workstation/local/module-process.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'mesh-msg-')); });
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });

function program(folder: string, mode = 0o755, body = '', name = 'h2a', shebang = '#!/usr/bin/env node'): string {
  mkdirSync(join(root, folder), { recursive: true });
  const path = join(root, folder, name);
  writeFileSync(path, `${shebang}\n${body}\n`);
  chmodSync(path, mode);
  return path;
}

describe('messaging module', () => {
  it('takes the first executable h2a of the PATH and ignores relative folders', () => {
    program('a', 0o644);
    const chosen = program('b');
    program('c');
    mkdirSync(join(root, 'd', 'h2a'), { recursive: true });
    const path = ['relative', '', ...['d', 'a', 'b', 'c'].map((folder) => join(root, folder))].join(':');
    expect(findProgram('h2a', path)).toBe(chosen);
    expect(findProgram('h2a', undefined)).toBeUndefined();
  });

  it('runs the supervised command with the settings in use today, and without H2A_ROOT', () => {
    const chosen = program('bin');
    const node = program('bin', 0o755, '', 'node');
    const env = { PATH: join(root, 'bin'), HOME: '/h' };
    expect(messagingModule({ ...env, H2A_ROOT: '/elsewhere' }).launch()).toEqual({
      command: node, args: ['--max-old-space-size=1024', chosen, 'mcp-central-serve', '--supervised'],
      env: { ...env, H2A_MCP_CENTRAL: '1',
        H2A_CENTRAL_WATCHDOG_TIMEOUT_MS: '5000', H2A_CENTRAL_WATCHDOG_MAX_FAILURES: '6' },
    });
    expect(messagingModule({ ...env, H2A_CENTRAL_WATCHDOG_TIMEOUT_MS: '7000' }).launch().env.H2A_CENTRAL_WATCHDOG_TIMEOUT_MS)
      .toBe('7000');
    expect(() => messagingModule({ HOME: root, PATH: '/nonexistent' }).launch())
      .toThrow(expect.objectContaining({ code: 'messaging-not-installed' }));
  });

  it('uses the Node of the PATH by default, and the Node of the service on request', () => {
    const chosen = program('bin');
    const launch = (node: string) => messagingModule({ HOME: root, PATH: join(root, 'bin'), SENTROPIC_MESH_MESSAGING_NODE: node }).launch();
    expect(() => launch('path')).toThrow(expect.objectContaining({ code: 'messaging-node-not-found' }));
    const node = program('bin', 0o755, '', 'node');
    expect(launch('path').command).toBe(node);
    expect(launch('service')).toMatchObject({ command: process.execPath,
      args: ['--max-old-space-size=1024', chosen, 'mcp-central-serve', '--supervised'] });
    expect(() => launch('other')).toThrow(expect.objectContaining({ code: 'messaging-node-invalid' }));
  });

  const LIMITS = 'CPUWeight=1000 MemoryHigh=8G MemoryMax=10G';

  it('puts its limits on a scope of its own, and the h2a process receives the same settings', () => {
    program('bin', 0o755, `console.log(JSON.stringify({ node: process.execArgv, args: process.argv.slice(2), pid: process.pid,
      timeout: process.env.H2A_CENTRAL_WATCHDOG_TIMEOUT_MS, failures: process.env.H2A_CENTRAL_WATCHDOG_MAX_FAILURES,
      options: process.env.NODE_OPTIONS ?? null, root: process.env.H2A_ROOT ?? null }));`);
    // Like the real one, this systemd-run becomes the command. It never talks to systemd.
    program('bin', 0o755, 'echo "$$ $*"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"', 'systemd-run', '#!/bin/sh');
    const inherited = { ...process.env };
    delete inherited.NODE_OPTIONS;
    const { command, args, env } = messagingModule({ ...inherited, PATH: `${join(root, 'bin')}:${process.env.PATH}`,
      H2A_ROOT: '/elsewhere', SENTROPIC_MESH_MESSAGING_LIMITS: LIMITS }).launch();
    const [scope, central] = spawnSync(command, args, { env, encoding: 'utf8' }).stdout.trim().split('\n');
    const pid = Number(scope!.split(' ')[0]);
    expect(scope!.slice(scope!.indexOf(' ') + 1, scope!.indexOf(' -- '))).toBe('--user --scope --quiet --collect --slice=app.slice '
      + '--property=OOMPolicy=continue --property=CPUWeight=1000 --property=MemoryHigh=8G --property=MemoryMax=10G');
    expect(JSON.parse(central!)).toEqual({ node: ['--max-old-space-size=1024'], args: ['mcp-central-serve', '--supervised'], pid,
      timeout: '5000', failures: '6', options: null, root: null });
  });

  it('refuses limits that it cannot read or apply, rather than run without them', () => {
    program('bin');
    program('bin', 0o755, '', 'node');
    const launch = (limits: string) => messagingModule({ HOME: root, PATH: join(root, 'bin'), SENTROPIC_MESH_MESSAGING_LIMITS: limits }).launch();
    expect(launch('').args).toContain('mcp-central-serve');
    expect(() => launch(LIMITS)).toThrow(expect.objectContaining({ code: 'messaging-limits-unavailable' }));
    for (const wrong of ['MemoryMax=lots', 'CPUWeight=1G', 'ExecStart=/bin/true', '--unit=x']) {
      expect(() => launch(wrong)).toThrow(expect.objectContaining({ code: 'messaging-limits-invalid' }));
    }
  });
});

describe('after the central ended', () => {
  it('waits for the operator on a pause, stands by behind another central, else restarts', () => {
    expect(centralDecision('{"running":false,"paused":true}')).toBe('paused');
    expect(centralDecision('{"running":"unverified","paused":true,"error":"x"}')).toBe('paused');
    expect(centralDecision('{"running":true,"paused":false}')).toBe('standby');
    for (const other of ['{"running":false,"paused":false}', '{"running":"unverified","paused":false}', '{}', 'null', '', 'text']) {
      expect(centralDecision(other)).toBe('restart');
    }
  });

  const ask = (body: string, signal = new AbortController().signal) => {
    program('bin', 0o755, body);
    // The setpriv of the Alpine test image lacks --pdeathsig. Like the real one, this one becomes the command.
    program('bin', 0o755, '[ "$1 $2 $3" = "--pdeathsig TERM --" ] || exit 9\nshift 3\nexec "$@"', 'setpriv', '#!/bin/sh');
    return askCentral({ PATH: `${join(root, 'bin')}:${process.env.PATH}` }, signal);
  };

  it('asks h2a itself, and reads the answer even when the command reports a problem', async () => {
    const answer = `if (process.argv.slice(2).join(' ') === 'central status --json') console.log('{"running":true,"paused":false}');`;
    expect(await ask(answer)).toBe('standby');
    expect(await ask(`${answer}\nprocess.exitCode = 2;`)).toBe('standby');
    expect(await ask('process.exitCode = 1;')).toBe('restart');
  });

  it('restarts when the status command hangs for 10 s, and stops asking when the service stops', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hang = 'console.log(\'{"running":true,"paused":false}\'); setInterval(() => {}, 1000);';
    let settled = false;
    const answer = ask(hang).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await answer).toBe('restart');
    const controller = new AbortController();
    const second = ask(hang, controller.signal);
    controller.abort();
    expect(await second).toBe('restart');
  });
});
