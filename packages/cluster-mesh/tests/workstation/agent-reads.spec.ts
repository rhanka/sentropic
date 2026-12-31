/**
 * SPEC §2 / row S1 (owner decision of 28/12): while an older agent runs (a
 * live `.runner.lock` without `reads`, or an unreadable one), `on` and
 * `autostart` refuse before any write, and `off <session>` stops EVERY
 * shared session instead of refusing. A lock with `reads: 5`, no lock, or a
 * dead owner work as today. `down` (and the revoke-all store path it uses)
 * is never refused.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { LocalRefusal } from '../../src/workstation/local/server.js';
import {
  resolveShareRevocationAckPath, resolveShareRevocationSignalPath, revokeSessionShare,
} from '../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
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
function seedThree(box: { readonly configDir: string; readonly env: Record<string, string> }) {
  for (const name of ['demo', 'other', 'third']) {
    expect(setShareOptIn({ ...box, sid: nativeCatalogueSid(name), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  }
}
/** Frozen 0.52.0 `parseShareAllowlistFile` rules (commit `63bd2d7ab2`): only
 * `version` and `entries` keys, versions 1 to 3, five identity fields per
 * entry. The older agent must accept the file the stop-everything path writes. */
function parseShareAllowlist052(raw: string): { version: number; entries: unknown[] } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (Object.keys(parsed).some(key => key !== 'version' && key !== 'entries')) return null;
  const { version, entries } = parsed as { version?: unknown; entries?: unknown };
  if ((version !== 1 && version !== 2 && version !== 3) || !Array.isArray(entries)) return null;
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== 5 || keys.join(',') !== 'hostGeneration,incarnation,optedInAt,shareRevision,sid') return null;
  }
  return { version, entries };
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

function leaveLockWithReads(box: { readonly configDir: string }, reads: unknown): void {
  const path = resolveRunnerLockPath(box);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: STARTED, token: TOKEN,
    reads, provenance: makeLockRec(TOKEN) })}\n`, { mode: 0o600 });
}

it.each([
  ['a string', '5'], ['a float', 5.5], ['zero', 0], ['negative', -1], ['a boolean', true], ['null', null],
] as const)('a live lock whose reads is %s counts as an older agent', (_label, reads) => {
  const box = setup();
  leaveLockWithReads(box, reads);
  expect(outdatedAgent(box)).toEqual({ startedAt: STARTED });
});

it('a lock that cannot be read counts as an older agent, never as no agent', () => {
  const box = setup();
  const path = resolveRunnerLockPath(box);
  mkdirSync(path, { recursive: true });
  expect(outdatedAgent(box)).toEqual({});
  rmSync(path, { recursive: true });
  leaveLock(box, 'outdated');
  if (process.getuid?.() !== 0) {
    const dir = dirname(path);
    chmodSync(dir, 0o000);
    try {
      expect(outdatedAgent(box)).toEqual({});
    } finally {
      chmodSync(dir, 0o700);
    }
  }
});

it('the store writers refuse under an older agent, except revoke-all', async () => {
  const box = setup();
  seed(box);
  leaveLock(box, 'outdated');
  const before = snapshot(box);
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('other'), hostGeneration: 'g', incarnation: 'i' }))
    .toMatchObject({ ok: false, reason: 'agent-outdated', message: expect.stringMatching(/older version/) });
  expect(clearShareOptIn(sid, box))
    .toMatchObject({ ok: false, reason: 'agent-outdated', message: expect.stringMatching(/nothing was changed/) });
  expect(snapshot(box)).toEqual(before);
  expect(await revokeSessionShare({ ...box, root: box.root, sid }))
    .toMatchObject({ ok: false, reason: 'agent-outdated' });
  expect(existsSync(resolveShareRevocationSignalPath(box))).toBe(false);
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

it('on refuses before any inventory or prompt write under an older agent', async () => {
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
  expect(snapshot(box)).toEqual(before);
  expect(existsSync(resolveShareRevocationSignalPath(box))).toBe(false);
});

it('off stops every shared session under an older agent and latches serving without an ack', async () => {
  const box = setup();
  seedThree(box);
  leaveLock(box, 'outdated');
  const off = await runRemoteControlVerbAsync('off', { ...box, session: sid, ackTimeoutMs: 60 });
  expect(off).toMatchObject({ ok: true, verb: 'off', stoppedAll: true, stoppedCount: 3, acked: false });
  if (off.ok) {
    expect(off.message).toContain('every shared session was stopped');
    expect(off.message).toContain('older version');
    expect(off.message).toContain('cannot stop one alone');
    expect(off.message).toContain('sharing stays unavailable until Remote is restarted');
    expect(off.message).toMatch(/unconfirmed|did not confirm/);
  }
  const raw = readFileSync(resolveShareAllowlistFilePath(box), 'utf8');
  expect(JSON.parse(raw)).toEqual({ version: 1, entries: [] });
  expect(parseShareAllowlist052(raw)).toEqual({ version: 1, entries: [] });
  const signal = JSON.parse(readFileSync(resolveShareRevocationSignalPath(box), 'utf8')) as Record<string, unknown>;
  expect(signal).toMatchObject({ t: 'revoke', sys: 'sig', all: true });
  expect(signal).not.toHaveProperty('sid');
  expect(JSON.parse(readFileSync(resolveShareServingStatePath(box.root), 'utf8')))
    .toMatchObject({ version: 1, serving: false });
});

it('off under an older agent does not latch serving when the agent acks the all signal', async () => {
  const box = setup();
  seedThree(box);
  leaveLock(box, 'outdated');
  const offPromise = runRemoteControlVerbAsync('off', { ...box, session: sid, ackTimeoutMs: 5_000 });
  const signalPath = resolveShareRevocationSignalPath(box);
  let signal: { seq?: number } | undefined;
  for (let attempt = 0; attempt < 200 && signal === undefined; attempt += 1) {
    if (existsSync(signalPath)) signal = JSON.parse(readFileSync(signalPath, 'utf8')) as { seq?: number };
    else await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(signal?.seq).toBeTypeOf('number');
  const ackPath = resolveShareRevocationAckPath({ root: box.root });
  mkdirSync(dirname(ackPath), { recursive: true });
  writeFileSync(ackPath, `${JSON.stringify({ t: 'revoked', sys: 'ack', seq: signal!.seq, at: Date.now(),
    scope: 'default', all: true, channels: [], sids: [] })}\n`, { mode: 0o600 });
  const off = await offPromise;
  expect(off).toMatchObject({ ok: true, verb: 'off', stoppedAll: true, stoppedCount: 3, acked: true });
  if (off.ok) expect(off.message).not.toMatch(/unconfirmed|did not confirm/);
  expect(JSON.parse(readFileSync(resolveShareAllowlistFilePath(box), 'utf8'))).toEqual({ version: 1, entries: [] });
  expect(existsSync(resolveShareServingStatePath(box.root))).toBe(false);
});

it('off under a current agent still stops only the named session', async () => {
  const box = setup();
  seedThree(box);
  leaveLock(box, 'current');
  const off = await runRemoteControlVerbAsync('off', { ...box, session: sid, ackTimeoutMs: 30 });
  expect(off).toMatchObject({ ok: true, verb: 'off', sessionId: sid, entryRemoved: true });
  if (off.ok) expect(off.stoppedAll).toBeUndefined();
  const file = readShareAllowlist(box);
  expect(file.ok && file.file.entries.map((entry) => entry.sid).sort()).toEqual(
    [nativeCatalogueSid('other'), nativeCatalogueSid('third')].sort());
  expect(file.ok && file.file.withdrawnSids).toEqual([sid]);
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

it('autostart refuses before saving the switch, as a plain Error with its own first line', async () => {
  const box = pairedBox();
  seed(box);
  leaveLock(box, 'outdated');
  const before = snapshot(box);
  const failure = await enableRemoteAutoStart(box.choice).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(LocalRefusal);
  expect((failure as Error).message).toContain(
    'h2a remote autostart: nothing was changed.\nThe Remote agent running since 2026-12-26 08:12:00 UTC');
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
