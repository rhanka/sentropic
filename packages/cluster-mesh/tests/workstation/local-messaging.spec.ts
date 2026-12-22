import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askCentral, centralDecision, messagingModule } from '../../src/workstation/local/messaging.js';
import { findProgram } from '../../src/workstation/local/module-process.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'mesh-msg-')); });
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });

function program(folder: string, mode = 0o755, body = ''): string {
  mkdirSync(join(root, folder), { recursive: true });
  const path = join(root, folder, 'h2a');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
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
    const env = { PATH: join(root, 'bin'), HOME: '/h' };
    expect(messagingModule({ ...env, H2A_ROOT: '/elsewhere' }).launch()).toEqual({
      command: chosen, args: ['mcp-central-serve', '--supervised'],
      env: { ...env, H2A_MCP_CENTRAL: '1', NODE_OPTIONS: '--max-old-space-size=1024',
        H2A_CENTRAL_WATCHDOG_TIMEOUT_MS: '5000', H2A_CENTRAL_WATCHDOG_MAX_FAILURES: '6' },
    });
    expect(messagingModule({ ...env, H2A_CENTRAL_WATCHDOG_TIMEOUT_MS: '7000' }).launch().env.H2A_CENTRAL_WATCHDOG_TIMEOUT_MS)
      .toBe('7000');
    expect(() => messagingModule({ PATH: '/nonexistent' }).launch())
      .toThrow(expect.objectContaining({ code: 'messaging-not-installed' }));
  });

  it('uses the Node of the PATH by default, and the Node of the service on request', () => {
    const chosen = program('bin');
    const launch = (node: string) => messagingModule({ PATH: join(root, 'bin'), SENTROPIC_MESH_MESSAGING_NODE: node }).launch();
    expect(launch('path').command).toBe(chosen);
    expect(launch('service')).toMatchObject({ command: process.execPath, args: [chosen, 'mcp-central-serve', '--supervised'] });
    expect(() => launch('other')).toThrow(expect.objectContaining({ code: 'messaging-node-invalid' }));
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
    return askCentral({ PATH: `${join(root, 'bin')}:${process.env.PATH}` }, signal);
  };

  it('asks h2a itself, and reads the answer even when the command reports a problem', async () => {
    const answer = `[ "$*" = "central status --json" ] && echo '{"running":true,"paused":false}'`;
    expect(await ask(answer)).toBe('standby');
    expect(await ask(`${answer}\nexit 2`)).toBe('standby');
    expect(await ask('exit 1')).toBe('restart');
  });

  it('restarts when the status command hangs for 10 s, and stops asking when the service stops', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hang = 'echo \'{"running":true,"paused":false}\'; exec sleep 600';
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
