/**
 * SPEC §2 / row S1: while an older agent runs (a live `.runner.lock` without
 * `reads`, or an unreadable one), `on`, `off` and `autostart` refuse before
 * any write. A lock with `reads: 5`, no lock, or a dead owner work as today.
 * `down` (and the revoke-all store path it uses) is never refused.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeLockRec } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { enableRemoteAutoStart } from '../../src/workstation/local/h2a/runtime/remote-agent/auto-start.js';
import { outdatedAgent, resolveRunnerLockPath, SHARE_FILE_VERSION } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { runRemoteControlVerb, runRemoteControlVerbAsync } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { resolveShareServingStatePath } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import {
  bindResumedShares, clearShareOptIn, readShareAllowlist, resolveShareAllowlistFilePath,
  revokeAllShareOptIns, setShareOptIn, shareStoreStamp, UNCHECKED_SHARES,
} from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { resolveShareRevocationSignalPath } from '../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { pairedBox } from './fixtures/auto-start.js';
import { createRemoteAgentSandbox, type RemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const TOKEN = 'a'.repeat(32);
const STARTED = '2026-12-26T08:12:00.000Z';
const sandboxes: RemoteAgentSandbox[] = [];
afterEach(() => { for (const sandbox of sandboxes.splice(0)) sandbox.dispose(); });

function setup() {
  const box = createRemoteAgentSandbox();
  sandboxes.push(box);
  return box;
}

type LockKind = 'outdated' | 'current' | 'dead' | 'garbage';
function leaveLock(box: { readonly configDir: string; readonly env: Record<string, string> }, kind: LockKind): string {
  const path = resolveRunnerLockPath(box);
  mkdirSync(dirname(path), { recursive: true });
  if (kind === 'garbage') writeFileSync(path, '{', { mode: 0o600 });
  else writeFileSync(path, `${JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: STARTED, token: TOKEN,
    ...(kind === 'current' ? { reads: SHARE_FILE_VERSION } : {}),
    provenance: kind === 'dead' ? { ...makeLockRec(TOKEN), start: 'proc:1' } : makeLockRec(TOKEN) })}\n`, { mode: 0o600 });
  return path;
}

const sid = nativeCatalogueSid('demo');
function seed(box: { readonly configDir: string; readonly env: Record<string, string> }) {
  expect(setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
}
function snapshot(box: RemoteAgentSandbox) {
  const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  return { share: read(resolveShareAllowlistFilePath(box)), serving: read(resolveShareServingStatePath(box.root)) };
}
const inventory = () => ({ complete: true, sessions: [{ id: 'demo', generation: 'g', incarnation: 'i',
  status: 'running' as const, socketPath: '/nowhere', cliHost: 'claude' as const }] });
describe('recognising an older agent', () => {
  it.each([
    ['no lock', undefined, null],
    ['live lock without reads', 'outdated', { startedAt: STARTED }],
    ['unreadable lock', 'garbage', {}],
    ['live lock with reads', 'current', null],
    ['dead owner', 'dead', null],
  ] as const)('%s', (_label, kind, expected) => {
    expect(SHARE_FILE_VERSION).toBe(5);
    const box = setup();
    if (kind !== undefined) leaveLock(box, kind);
    expect(outdatedAgent(box)).toEqual(expected);
  });
});

it('the store writers refuse under an older agent, except revoke-all', () => {
  const box = setup();
  seed(box);
  leaveLock(box, 'outdated');
  const before = snapshot(box);
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('other'), hostGeneration: 'g', incarnation: 'i' }))
    .toMatchObject({ ok: false, reason: 'agent-outdated', message: expect.stringMatching(/older version/) });
  expect(clearShareOptIn(sid, box))
    .toMatchObject({ ok: false, reason: 'agent-outdated', message: expect.stringMatching(/nothing was changed/) });
  expect(snapshot(box)).toEqual(before);
  expect(revokeAllShareOptIns(box)).toMatchObject({ ok: true, revoked: 1 });
  expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
});

it('bindResumedShares writes nothing under an older agent', () => {
  const box = setup();
  expect(setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'i', claudeProof: 'b'.repeat(64) }).ok).toBe(true);
  const match = (grant: { claudeProof?: string }) => ({ sid, generation: 'g', incarnation: 'i', proof: grant.claudeProof, aliases: [] });
  const bind = () => bindResumedShares({ ...box, stamp: shareStoreStamp(box), current: () => true, match });
  expect(bind().has(sid)).toBe(true);
  leaveLock(box, 'outdated');
  const before = snapshot(box);
  expect(bind()).toBe(UNCHECKED_SHARES);
  expect(snapshot(box)).toEqual(before);
});

it('on and off refuse before any inventory, prompt, signal or latch write', async () => {
  const box = setup();
  seed(box);
  leaveLock(box, 'outdated');
  const before = snapshot(box);
  const readInventory = vi.fn(async () => inventory());
  const ask = vi.fn(async () => 'accepted' as 'refused' | 'accepted');
  const on = await runRemoteControlVerbAsync('on', { ...box, session: sid, isInteractive: true, confirm: 'on',
    liveChat: true, askConversation: ask, readNativeInventory: readInventory });
  expect(on).toMatchObject({ ok: false, reason: 'agent-outdated' });
  if (!on.ok) expect(on.message).toContain(
    'h2a remote on: nothing was changed.\nThe Remote agent running since 2026-12-26 08:12:00 UTC');
  expect(readInventory).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
  const off = await runRemoteControlVerbAsync('off', { ...box, session: sid });
  expect(off).toMatchObject({ ok: false, reason: 'agent-outdated' });
  if (!off.ok) expect(off.message).toContain(
    'h2a remote off: nothing was changed. This session is STILL SHARED.');
  expect(snapshot(box)).toEqual(before);
  expect(existsSync(resolveShareRevocationSignalPath(box))).toBe(false);
});

it('on works as today with reads: 5, and the store works with a dead owner', async () => {
  const box = setup();
  const lock = leaveLock(box, 'current');
  expect((await runRemoteControlVerbAsync('on', { ...box, session: sid, isInteractive: true, confirm: 'on',
    readNativeInventory: async () => inventory() })).ok).toBe(true);
  rmSync(lock);
  leaveLock(box, 'dead');
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('other'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  expect(clearShareOptIn(sid, box).ok).toBe(true);
});

it('autostart refuses before saving the switch', async () => {
  const box = pairedBox();
  seed(box);
  leaveLock(box, 'outdated');
  const before = snapshot(box);
  await expect(enableRemoteAutoStart(box.choice)).rejects.toThrow(/nothing was changed[\s\S]*older version/);
  expect(existsSync(box.setting)).toBe(false);
  expect(snapshot(box)).toEqual(before);
});

it('down still stops sharing under an older agent', () => {
  const box = setup();
  seed(box);
  const lock = leaveLock(box, 'outdated');
  const result = runRemoteControlVerb('down', { ...box, stopAgent: () => { rmSync(lock); return true; } });
  expect(result).toMatchObject({ ok: true });
  expect(readShareAllowlist(box)).toMatchObject({ file: { entries: [] } });
});
