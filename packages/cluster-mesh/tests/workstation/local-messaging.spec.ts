import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findProgram, messagingExit, messagingModule } from '../../src/workstation/local/messaging.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'mesh-msg-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function program(folder: string, mode = 0o755): string {
  mkdirSync(join(root, folder), { recursive: true });
  const path = join(root, folder, 'h2a');
  writeFileSync(path, '#!/bin/sh\n');
  chmodSync(path, mode);
  return path;
}

describe('messaging module', () => {
  it('follows the exit codes of the h2a central', () => {
    expect(messagingExit(0)).toEqual({ action: 'paused', reason: 'messaging-paused' });
    expect(messagingExit(1)).toEqual({ action: 'restart' });
    expect(messagingExit(2)).toEqual({ action: 'stopped', reason: 'messaging-configuration' });
    expect(messagingExit(3)).toEqual({ action: 'stopped', reason: 'messaging-disk-or-permissions' });
    expect(messagingExit(null)).toEqual({ action: 'restart' });
  });

  it('takes the first executable h2a of the PATH and ignores relative folders', () => {
    program('a', 0o644);
    const chosen = program('b');
    program('c');
    mkdirSync(join(root, 'd', 'h2a'), { recursive: true });
    const path = ['relative', '', ...['d', 'a', 'b', 'c'].map((folder) => join(root, folder))].join(':');
    expect(findProgram('h2a', path)).toBe(chosen);
    expect(findProgram('h2a', undefined)).toBeUndefined();
  });

  it('runs the existing supervised command with the environment of its own unit', () => {
    const chosen = program('bin');
    const env = { PATH: join(root, 'bin'), HOME: '/h', H2A_SETTING: 'x' };
    expect(messagingModule(env).launch()).toEqual({
      command: chosen, args: ['mcp-central-serve', '--supervised'],
      env: { ...env, H2A_MCP_CENTRAL: '1', NODE_OPTIONS: '--max-old-space-size=1024' },
    });
    expect(messagingModule({ ...env, NODE_OPTIONS: '--max-old-space-size=2048' }).launch().env.NODE_OPTIONS)
      .toBe('--max-old-space-size=2048');
    expect(() => messagingModule({ PATH: '/nonexistent' }).launch())
      .toThrow(expect.objectContaining({ code: 'messaging-not-installed' }));
  });
});
