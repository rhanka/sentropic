import { renameSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import { createCatalogueProjector, type RemoteNativeInventory } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { verifyAutomaticShares } from '../../src/workstation/local/h2a/runtime/remote-agent/resume-shares.js';
import { resolveExclusionsFilePath } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { clearShareOptIn, readShareAllowlist, revokeAllShareOptIns, setShareOptIn, shareStoreStamp, UNCHECKED_SHARES } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { session } from './fixtures/auto-resume.js';

it('keeps a destination off when the only grant learns proof later', async () => {
  const { box, sid, options, grant, first, next } = await session();
  const terminal = { ...box, sid, hostGeneration: first.generation, incarnation: first.incarnation };
  expect(setShareOptIn(terminal).ok).toBe(true);
  expect(grant()?.claudeProof).toBeUndefined();
  const target = nativeCatalogueSid('other');
  expect(clearShareOptIn(target, box)).toMatchObject({ ok: true, removed: false });
  const exact = { complete: true, sessions: [first] };
  await verifyAutomaticShares(exact, { ...options, captureOnly: true, read: async () => exact });
  expect(grant()?.claudeProof).toBeDefined();
  const reopened = { complete: true, sessions: [{ ...next, id: 'other' }] };
  expect((await verifyAutomaticShares(reopened, { ...options, read: async () => reopened })).size).toBe(0);
  expect(clearShareOptIn(target, box).ok).toBe(true);
  expect(revokeAllShareOptIns(box).ok).toBe(true);
  // The worker repeats the caller's withdrawal while a new opt-in is pending.
  const expectedStoreStamp = shareStoreStamp(box);
  expect(revokeAllShareOptIns(box, 'immediate')).toMatchObject({ ok: true, revoked: 0 });
  expect(setShareOptIn({ ...terminal, expectedStoreStamp })).toMatchObject({ ok: false, reason: 'invalid-session' });
  expect(readShareAllowlist(box)).toMatchObject({ file: { version: 4, entries: [], withdrawnSids: [target] } });
  expect(setShareOptIn(terminal).ok).toBe(true);
  expect(readShareAllowlist(box)).toMatchObject({ file: { withdrawnSids: [target] } });
  expect(setShareOptIn({ ...terminal, sid: target }).ok).toBe(true);
  expect(readShareAllowlist(box)).toMatchObject({ file: { version: 1 } });
});

it.each(['terminal', 'live', 'history'])('retains only %s across a verified process change', async scope => {
  const { options, inventory, before, grant, sid, next } = await session(scope);
  const accepted = await verifyAutomaticShares(inventory, options);
  const after = grant()!;
  expect(accepted).toEqual(new Map([[sid, after.shareRevision]]));
  expect(options.find.mock.calls.filter(([pid]) => pid === next.pid)).toHaveLength(2);
  expect(after.shareRevision).not.toBe(before.shareRevision);
  expect(after).toMatchObject({ hostGeneration: '2', incarnation: 'two', optedInAt: before.optedInAt });
  expect(after.liveChatRevision).toBe(scope === 'terminal' ? undefined : after.shareRevision);
  expect(after.historyRevision).toBe(scope === 'history' ? after.shareRevision : undefined);
  expect(after.historyConsent).toBe(scope === 'history' ? HISTORY_CONSENT : undefined);
  expect(JSON.stringify(after)).not.toMatch(/claude-original|only-the-fixture/);
  await verifyAutomaticShares(inventory, options);
  expect(grant()).toEqual(after);
});

it.each(['absent', 'other sid and session', 'ambiguous', 'partial', 'exited', 'different Claude', 'cwd', 'replaced file',
  'no proof', 'revoked', 'host changed', 'stopped'])('does not transfer a grant with %s', async problem => {
  const { options, inventory, before, grant, source, next } = await session('history');
  const read = async (): Promise<RemoteNativeInventory> => problem === 'host changed'
    ? { complete: true, sessions: [{ ...next, pid: next.pid + 1 }] } : inventory;
  const find = async (pid: number) => {
    const record = source(pid);
    if (problem === 'no proof') return null;
    if (problem === 'different Claude' || problem === 'other sid and session') record.sessionId = 'other-session';
    if (problem === 'cwd') record.cwd = '/elsewhere';
    if (problem === 'replaced file') record.transcript.ino++;
    return record;
  };
  const observed: RemoteNativeInventory = { complete: problem !== 'partial', sessions:
    problem === 'absent' ? [] : problem === 'other sid and session' ? [{ ...next, id: 'other' }] :
      problem === 'exited' ? [{ ...next, status: 'exited' }] : problem === 'ambiguous' ? [next, next] : [next] };
  const accepted = await verifyAutomaticShares(observed, { ...options, find, read,
    revoked: () => problem === 'revoked', current: () => problem !== 'stopped' });
  expect(accepted.size).toBe(0);
  // A refusal cuts at once. Only an unfinished check lets a control wait.
  expect(accepted === UNCHECKED_SHARES).toBe(problem === 'partial' || problem === 'stopped');
  expect(grant()).toEqual(before);
});

it.each(['off', 'narrow'])('an intervening %s always wins against the late proof', async action => {
  const { box, inventory, sid, first, options, grant, source } = await session('history');
  const find = async (pid: number) => {
    expect(clearShareOptIn(sid, box).ok).toBe(true);
    if (action === 'narrow') expect(setShareOptIn({ ...box, sid,
      hostGeneration: first.generation, incarnation: first.incarnation }).ok).toBe(true);
    return source(pid);
  };
  expect((await verifyAutomaticShares(inventory, { ...options, find })).size).toBe(0);
  if (action === 'off') expect(grant()).toBeUndefined();
  else {
    expect(grant()?.incarnation).toBe(first.incarnation);
    expect(grant()?.historyConsent).toBeUndefined();
  }
});

it('reports a withheld share and opens only after the same Claude session reappears', async () => {
  const { box, inventory, grant, before, options, sid } = await session('history');
  const withheld = vi.fn();
  let visible = false;
  const catalogue = createCatalogueProjector({ ...box, readPresences: () => [], pollIntervalMs: 15,
    coalesceWindowMs: 0, readNativeInventory: async () => inventory,
    findConversation: pid => visible ? options.find(pid) : Promise.resolve(null),
    automatic: { selected: () => true, withheld } });
  catalogue.startWatch(() => {});
  try {
    await vi.waitFor(() => expect(withheld).toHaveBeenCalledWith(1));
    expect(catalogue.getProjection()?.rows).toEqual([]);
    expect((await catalogue.resolveOpen(sid)).ok).toBe(false);
    visible = true;
    await vi.waitFor(() => expect(withheld).toHaveBeenCalledWith(0));
    expect(catalogue.getProjection()?.rows.map(row => row.sessionId)).toEqual([sid]);
    expect((await catalogue.resolveOpen(sid)).ok).toBe(true);
    const send = vi.fn();
    expect(catalogue.withShareAllowed(sid, send, { shareRevision: before.shareRevision }).allowed).toBe(false);
    expect(catalogue.withShareAllowed(sid, send, { shareRevision: grant()!.shareRevision }).allowed).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { catalogue.stopWatch(); }
});

it('rejects a transcript replaced after both scans inside the locked grant check', async () => {
  const { inventory, grant, before, options, next, source } = await session();
  const { path } = source(next.pid).transcript;
  const revoked = vi.fn(() => {
    renameSync(path, path + '.old');
    writeFileSync(path, '', { mode: 0o600 });
    return false;
  });
  expect((await verifyAutomaticShares(inventory, { ...options, revoked })).size).toBe(0);
  expect(revoked).toHaveBeenCalledOnce();
  expect(grant()).toEqual(before);
});

it('an alias excluded during a lookup still denies the commit', async () => {
  const { box, inventory, sid, options, grant, before, source } = await session();
  const alias = nativeCatalogueSid('excluded-alias');
  const find = async (pid: number) => {
    writeFileSync(resolveExclusionsFilePath(box), JSON.stringify({ version: 2,
      entries: [{ sid: alias, updatedAt: new Date().toISOString() }] }), { mode: 0o600 });
    return source(pid);
  };
  const restored = await verifyAutomaticShares(inventory, { ...options, aliases: () => [alias], find });
  expect(restored.has(sid)).toBe(false);
  expect(grant()).toEqual(before);
});

it('an unbound terminal needs the exact tuple and cannot learn another process on a poll', async () => {
  const { box, sid, options, grant, first, inventory } = await session();
  expect(setShareOptIn({ ...box, sid, hostGeneration: first.generation, incarnation: first.incarnation }).ok).toBe(true);
  const exact = { complete: true, sessions: [first] };
  expect((await verifyAutomaticShares(exact, options)).get(sid)).toBe(grant()!.shareRevision);
  expect((await verifyAutomaticShares(inventory, options)).size).toBe(0);
  expect(options.find).not.toHaveBeenCalled();
  expect(grant()?.claudeProof).toBeUndefined();
  await verifyAutomaticShares(exact, { ...options, captureOnly: true, read: async () => exact });
  expect(grant()?.claudeProof).toBeDefined();
  expect((await verifyAutomaticShares(inventory, options)).has(sid)).toBe(true);
});
