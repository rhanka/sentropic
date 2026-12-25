import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { stalled } from './stalled.js';
import { withHandoff } from '../../../src/workstation/conversation/handoff.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { nativeCatalogueSid, presenceCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { clearShareOptIn, resolveShareAllowlistFilePath, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { clearSessionExcluded, linkExclusionAlias, setSessionExcluded, setSessionExcludedAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import * as shares from '../../../src/workstation/link/share-allowlist.js';
import * as exclusions from '../../../src/workstation/link/exclusions.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); });

function shared(optIn = setShareOptIn) {
  const sandbox = createRemoteAgentSandbox();
  cleanups.push(() => sandbox.dispose());
  const sid = nativeCatalogueSid('demo');
  const where = { configDir: sandbox.configDir, env: sandbox.env, root: sandbox.root };
  const grant = { ...where, sid, hostGeneration: 'g', incarnation: 'i', liveChat: true, historyConsent: HISTORY_CONSENT } as const;
  expect(optIn(grant).ok).toBe(true);
  return { where, grant, sid };
}

it('waits for a finishing sender and cancels its record before acknowledging', async () => {
  const { where, sid } = shared();
  const file = resolveShareAllowlistFilePath(where);
  const receipt = join(where.root, 'receipt');
  const sender = fork(new URL('./pending-sender.mjs', import.meta.url), [file, where.root, receipt, 'finishing'],
    { execArgv: [], env: where.env });
  const exit = once(sender, 'exit');
  try {
    const ready = await Promise.race([once(sender, 'message'), exit]);
    expect(ready[0]).toBe('checked');
    expect(clearShareOptIn(sid, where).ok).toBe(true);
    expect(readFileSync(receipt, 'utf8')).toBe('withheld');
    expect((await exit)[0]).toBe(0);
    expect(clearShareOptIn(sid, where)).toMatchObject({ ok: true, removed: false });
  } finally {
    await exit;
  }
});

it.each(['one', 'all', 'exclude', 'async', 'alias', 'link exclude', 'link async', 'link alias'])(
  'confirms %s while a pinned sender is waiting for the terminal lock', async action => {
    const { where, sid } = shared();
    const alias = presenceCatalogueSid('other');
    if (action.endsWith('alias')) expect(setSessionExcluded(alias, where).ok).toBe(true);
    const file = resolveShareAllowlistFilePath(where);
    const receipt = join(where.root, 'receipt');
    const sender = fork(new URL('./pending-sender.mjs', import.meta.url), [file, where.root, receipt, 'terminal'],
      { execArgv: [], env: where.env });
    const exit = once(sender, 'exit');
    try {
      expect((await Promise.race([once(sender, 'message'), exit]))[0]).toBe('checked');
      const store = action.startsWith('link ') ? exclusions : { setSessionExcluded, setSessionExcludedAsync, linkExclusionAlias };
      const result = action === 'one' ? clearShareOptIn(sid, where)
        : action === 'all' ? shares.revokeAllShareOptIns(where)
        : action.endsWith('alias') ? store.linkExclusionAlias(alias, sid, where)
        : action.endsWith('async') ? await store.setSessionExcludedAsync(sid, where)
        : store.setSessionExcluded(sid, where);
      expect(result).toMatchObject({ ok: true });
      expect(readFileSync(receipt, 'utf8')).toBe('withheld');
      expect((await exit)[0]).toBe(0);
    } finally { await exit; }
  });

it('does not confirm an immediate withdrawal while a sender is still finishing', async () => {
  const { where, grant } = shared();
  const withdraw = () => shares.revokeAllShareOptIns(where, 'immediate');
  const wait = vi.spyOn(Atomics, 'wait');
  try {
    await stalled(where, () => {
      expect(withdraw()).toMatchObject({ ok: false, reason: 'deny-unconfirmed' });
    });
    expect(shares.setShareOptIn(grant).ok).toBe(true);
    await withHandoff(dirname(resolveShareAllowlistFilePath(where)), where.root, async current => {
      expect(current()).toBe(true);
      const result = withdraw();
      expect(current()).toBe(false);
      expect(shares.readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
      expect(result).toMatchObject({ ok: false, reason: 'deny-unconfirmed' });
    });
    expect(wait).not.toHaveBeenCalled();
    expect(withdraw()).toMatchObject({ ok: true, revoked: 0 });
  } finally { wait.mockRestore(); }
});

it('keeps the live pin but prevents dispatch after a timed-out withdrawal', async () => {
  const { where, sid } = shared();
  let result;
  await stalled(where, pins => {
    result = clearShareOptIn(sid, where);
    expect(pins()).toHaveLength(1);
  });
  expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/withdrawal is in force.*retry.*confirm/i) });
  expect(clearShareOptIn(sid, where)).toMatchObject({ ok: true, removed: false });
});

it('removes the registration of a sender that died before dispatch', async () => {
  const { where, sid } = shared();
  let pin = '';
  await stalled(where, pins => { pin = join('/dev/shm', pins()[0]!); }, true);
  try {
    expect(existsSync(pin)).toBe(true);
    expect(clearShareOptIn(sid, where).ok).toBe(true);
    expect(existsSync(pin)).toBe(false);
  } finally { if (existsSync(pin)) rmdirSync(pin); }
});

it('cancels but keeps a registration without waiting when the OS refuses the liveness probe', async () => {
  const { where, sid } = shared();
  await stalled(where, pins => {
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('unknown liveness'), { code: 'EPERM' });
    });
    const wait = vi.spyOn(Atomics, 'wait');
    try {
      expect(clearShareOptIn(sid, where)).toMatchObject({ ok: false, message: expect.stringMatching(/in force/) });
      expect(pins()).toHaveLength(1);
      expect(clearShareOptIn(sid, where)).toMatchObject({ ok: false, reason: 'deny-unconfirmed' });
      expect(wait).not.toHaveBeenCalled();
    } finally { probe.mockRestore(); wait.mockRestore(); }
  });
});

it('cancels an unidentifiable sender without probing, removing or waiting for it', () => {
  const { where, sid } = shared();
  const { dev, ino } = statSync(dirname(resolveShareAllowlistFilePath(where)), { bigint: true });
  const pin = join('/dev/shm', `.sentropic-sx-${process.getuid!()}.${dev}-${ino}.1-1.invalid.test`);
  mkdirSync(pin, { mode: 0o700 });
  const wait = vi.spyOn(Atomics, 'wait');
  const probe = vi.spyOn(process, 'kill');
  try {
    expect(clearShareOptIn(sid, where)).toMatchObject({ ok: false, reason: 'deny-unconfirmed' });
    expect(statSync(pin).mode & 0o200).toBe(0);
    expect(probe).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
  } finally {
    probe.mockRestore();
    wait.mockRestore();
    rmdirSync(pin);
  }
  expect(clearShareOptIn(sid, where)).toMatchObject({ ok: true, removed: false });
});

it.each(['one', 'all'])('reports an unconfirmed link withdrawal for %s after publishing the deny', async scope => {
  const { where, sid } = shared(shares.setShareOptIn);
  const withdraw = () => scope === 'one' ? shares.clearShareOptIn(sid, where) : shares.revokeAllShareOptIns(where);
  await stalled(where, () => {
    expect(withdraw()).toMatchObject({ ok: false, reason: 'deny-unconfirmed', message: expect.stringMatching(/in force/) });
    expect(shares.readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
  });
  expect(withdraw().ok).toBe(true);
});

it.each([
  { store: 'agent', optIn: setShareOptIn, exclude: setSessionExcluded, allow: clearSessionExcluded },
  { store: 'link', optIn: shares.setShareOptIn, exclude: exclusions.setSessionExcluded, allow: exclusions.clearSessionExcluded },
])('does not fail a published grant behind an old sender in the $store store', async ({ optIn, exclude, allow }) => {
  const { where, grant, sid } = shared(optIn);
  await stalled(where, () => {
    expect.soft(optIn(grant)).toMatchObject({ ok: true, replaced: true });
    expect.soft(exclude(sid, where)).toMatchObject({ ok: false, message: expect.stringMatching(/in force.*retry/i) });
    expect(allow(sid, where)).toMatchObject({ ok: true, excluded: false });
  });
});
