/**
 * Review B8 / answer 6: `writePresenceUnfenced` stamps `bootId` beside the
 * write; it must also stamp the process start time when the row lacks one,
 * so a live legacy row heals at its next heartbeat without a restart.
 * A present (even different) value is never overwritten, a mirrored record
 * is never touched, and an unreadable pid simply stays unstamped.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import * as presence from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import { localStorePaths, presenceFile } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(process.cwd(), 'tmp-starttime-'));
  roots.push(root);
  createLocalStore({ root });
  return root;
}

const at = new Date().toISOString();
function session(overrides: Partial<H2ASession> = {}): H2ASession {
  return {
    sessionId: 'sess:starttime',
    instance: 'claude:starttime:aaaaaaaaaaaa',
    host: 'claude',
    startedAt: at,
    heartbeatAt: at,
    state: 'live',
    interests: { scopes: ['scope:default'], negotiations: [] },
    subscribedTopics: [],
    ...overrides,
  } as H2ASession;
}

describe('presence startTime stamp at write (B8)', () => {
  it('stamps the live process start time when the row lacks one', () => {
    const root = fixtureRoot();
    presence.writePresence(root, session({ pid: process.pid }));
    expect(presence.readPresence(root, 'sess:starttime')?.startTime)
      .toBe(presence.readProcFrame(process.pid, true)?.startTime);
  });

  it('never overwrites a different existing startTime', () => {
    const root = fixtureRoot();
    presence.writePresence(root, session({ pid: process.pid, startTime: 1 }));
    expect(presence.readPresence(root, 'sess:starttime')?.startTime).toBe(1);
  });

  it('never touches a mirrored record', () => {
    const root = fixtureRoot();
    presence.writePresence(root, session({ pid: process.pid, mirroredAt: at }));
    expect(presence.readPresence(root, 'sess:starttime')?.startTime).toBeUndefined();
  });

  it('stays unstamped when the pid has no live frame, and without a pid', () => {
    const root = fixtureRoot();
    presence.writePresence(root, session({ pid: 999_999_937 }));
    expect(presence.readPresence(root, 'sess:starttime')?.startTime).toBeUndefined();
    presence.writePresence(root, session({ sessionId: 'sess:nopid' }));
    expect(presence.readPresence(root, 'sess:nopid')?.startTime).toBeUndefined();
  });

  it('heals a legacy on-disk row at its next heartbeat, mismatched rows unchanged', () => {
    const root = fixtureRoot();
    const file = presenceFile(localStorePaths(root), 'sess:starttime');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(session({ pid: process.pid }))}\n`, 'utf8');
    const healed = presence.updatePresence(root, 'sess:starttime', { heartbeatAt: new Date().toISOString() });
    expect(healed?.startTime).toBe(presence.readProcFrame(process.pid, true)?.startTime);

    const other = session({ sessionId: 'sess:other', pid: process.pid, startTime: 7 });
    writeFileSync(presenceFile(localStorePaths(root), 'sess:other'), `${JSON.stringify(other)}\n`, 'utf8');
    const kept = presence.updatePresence(root, 'sess:other', { heartbeatAt: new Date().toISOString() });
    expect(kept?.startTime).toBe(7);
  });

  it('accepts a second superseding open by the same process that observes no start time', () => {
    const root = fixtureRoot();
    presence.writePresence(root, session({ pid: process.pid }));
    const stamped = presence.readPresence(root, 'sess:starttime')?.startTime;
    expect(stamped).toBe(presence.readProcFrame(process.pid, true)?.startTime);
    const second = presence.writePresenceSuperseding(root, session({ sessionId: 'sess:second', pid: process.pid }));
    expect(second.liveConflict).toBeUndefined();
    expect(second.superseded).toEqual(['sess:starttime']);
    expect(presence.readPresence(root, 'sess:second')?.startTime).toBe(stamped);
  });

  it('does not stamp the start time of another live process', () => {
    const root = fixtureRoot();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('spawned child has no pid');
      expect(presence.readProcFrame(pid, true)?.startTime).toBeGreaterThan(0);
      presence.writePresence(root, session({ pid }));
      expect(presence.readPresence(root, 'sess:starttime')?.startTime).toBeUndefined();
    } finally {
      child.kill();
    }
  });
});
