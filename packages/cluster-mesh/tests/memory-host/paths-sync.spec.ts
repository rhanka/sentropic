// What reaches the disk before a write is said done. A rename keeps the inode, so the synced file is recognised.
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSessionStore } from '../../src/memory-host/hook/session-state.js';
import { memoryStatePaths } from '../../src/memory-host/paths.js';
import { createHome, type Home } from './fixture.js';

const synced = vi.hoisted(() => new Set<number>());
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fsyncSync: (fd: number): void => { fs.fsyncSync(fd); synced.add(fs.fstatSync(fd).ino); } };
});

let h: Home;
beforeEach(() => { h = createHome(); synced.clear(); });
afterEach(() => h.remove());

it('syncs the token, the key and the enrolment, with their folders', async () => {
  const workspaceId = await h.enrol({ clients: [{ cli: 'claude' }] });
  const paths = memoryStatePaths(h.stateDir);
  for (const file of [paths.tokenFile(workspaceId, 'claude'), paths.pseudonymKeyFile(workspaceId), paths.enrolmentFile]) {
    expect([file, synced.has(statSync(file).ino), synced.has(statSync(dirname(file)).ino)]).toEqual([file, true, true]);
  }
});

it('does not make a hook wait for the disk to write the note of its session', () => {
  const store = createSessionStore(h.stateDir, h.time.now);
  store.write('claude', 'one', { folder: h.root });
  expect(store.read('claude', 'one')).toEqual({ folder: h.root });
  expect(synced.size).toBe(0);
});
