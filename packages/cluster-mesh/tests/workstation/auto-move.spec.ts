import * as exclusions from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { renameSync, statSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import { createCatalogueProjector as publicLink } from '../../src/workstation/link/index.js';
import { createCatalogueProjector } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { isConversationAllowed } from '../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import { setSessionExcluded } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { verifyAutomaticShares } from '../../src/workstation/local/h2a/runtime/remote-agent/resume-shares.js';
import { runRemoteControlVerb } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlStatus, remoteControlStatusLine } from '../../src/workstation/local/h2a/runtime/remote-agent/status.js';
import { writeLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { clearShareOptIn, readShareOptIn, setShareOptIn, UNCHECKED_SHARES, withShareGateDecision }
  from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { session } from './fixtures/auto-resume.js';

async function reboot(scope = 'history') {
  const fixture = await session(scope, false);
  const { box, next, first, options, grant, before } = fixture;
  // The original process is already gone when the person arms automatic return.
  await box.enable();
  expect(grant()).toEqual(before);
  const { automatic } = await box.prepare();
  const owner = { ...next, id: 'new-shell' };
  const sid = nativeCatalogueSid(owner.id);
  const inventory = { complete: true, sessions: [owner, { ...first, pid: 456, generation: '2' }] };
  return { ...fixture, owner, inventory, target: sid, moved: () => readShareOptIn({ ...box, sid }),
    options: { ...options, current: automatic.selected, read: async () => inventory } };
}

it.each(['terminal', 'live', 'history'])('moves only the %s grant even if the original name was reused', async scope => {
  const { box, before, grant, moved, inventory, target, options, sid, owner } = await reboot(scope);
  const allowed = await verifyAutomaticShares(inventory, options);
  const after = moved()!;
  expect(grant()).toBeUndefined();
  expect(allowed).toEqual(new Map([[target, after.shareRevision]]));
  expect(after.shareRevision).not.toBe(before.shareRevision);
  expect(after).toMatchObject({ hostGeneration: '2', incarnation: 'two', optedInAt: before.optedInAt, priorSids: [sid] });
  expect(after.liveChatRevision).toBe(scope === 'terminal' ? undefined : after.shareRevision);
  expect(after.historyRevision).toBe(scope === 'history' ? after.shareRevision : undefined);
  expect(after.historyConsent).toBe(scope === 'history' ? HISTORY_CONSENT : undefined);
  const send = vi.fn();
  expect(withShareGateDecision({ ...box, ...before }, send).allowed).toBe(false);
  expect(withShareGateDecision({ ...box, ...after, shareRevision: before.shareRevision }, send).allowed).toBe(false);
  expect(withShareGateDecision({ ...box, ...after }, send).allowed).toBe(true);
  expect(await isConversationAllowed({ ...box, ...after, owner, findClaude: options.find })).toBe(scope === 'history');
  expect(send).toHaveBeenCalledOnce();
  expect(await verifyAutomaticShares(inventory, options)).toEqual(allowed);
  expect(moved()).toEqual(after);
});

it.each(['duplicate', 'late duplicate', 'partial', 'new process', 'new child', 'changed conversation', 'file replaced', 'lookup error',
  'no native', 'occupied', 'duplicate grant', 'internal', 'revoked'])('withholds a move on %s', async reason => {
  const { box, grant, before, inventory, options, owner, source, target } = await reboot();
  const duplicate = { ...owner, id: 'second', pid: 872 };
  if (reason === 'duplicate') inventory.sessions.push(duplicate);
  if (reason === 'no native') inventory.sessions = [];
  if (reason === 'internal') owner.id = 'companion.h2a';
  if (reason === 'occupied' || reason === 'duplicate grant') {
    expect(setShareOptIn({ ...box, hostGeneration: 'another', incarnation: 'other',
      sid: reason === 'occupied' ? target : nativeCatalogueSid('conflict'),
      ...(reason === 'duplicate grant' && { claudeProof: before.claudeProof }) }).ok).toBe(true);
  }
  const read = async () => {
    if (reason === 'file replaced') {
      const { path } = source(owner.pid).transcript;
      renameSync(path, path + '.old');
      writeFileSync(path, '', { mode: 0o600 });
    }
    const latest = [reason === 'new process' ? { ...owner, pid: 876 } : owner];
    if (reason === 'late duplicate') latest.push(duplicate);
    return { complete: reason !== 'partial', sessions: latest };
  };
  const find = async (pid: number) => {
    if (reason === 'lookup error' && pid !== owner.pid) throw new Error('unreadable owner');
    const record = await options.find(pid);
    if (reason === 'new child' && options.find.mock.calls.length > 2) record.procStart = 'different';
    if (reason === 'changed conversation' && options.find.mock.calls.length > 2) record.sessionId = 'other-session';
    const { dev, ino } = statSync(record.transcript.path);
    return { ...record, transcript: { path: record.transcript.path, dev, ino } };
  };
  const accepted = await verifyAutomaticShares(inventory, { ...options, read, find, revoked: () => reason === 'revoked' });
  expect(accepted.size).toBe(0);
  // A refusal cuts at once. Only an unfinished check lets a control wait.
  expect(accepted === UNCHECKED_SHARES).toBe(reason === 'partial' || reason === 'lookup error');
  expect(grant()).toEqual(before);
});

it.each(['exclude old', 'exclude new', 'off old', 'off new', 'kill', 'down'])('an intervening %s wins', async action => {
  const { box, grant, moved, before, inventory, target, options, sid } = await reboot();
  const read = async () => {
    const id = action.endsWith('new') ? target : sid;
    if (action.startsWith('exclude')) expect(setSessionExcluded(id, box).ok).toBe(true);
    else if (action.startsWith('off')) expect(clearShareOptIn(id, box).ok).toBe(true);
    else expect(runRemoteControlVerb(action, { ...box, confirm: action, isInteractive: true }).ok).toBe(true);
    return inventory;
  };
  expect((await verifyAutomaticShares(inventory, { ...options, read })).size).toBe(0);
  expect(moved()).toBeUndefined();
  expect(grant()).toEqual(['off old', 'kill', 'down'].includes(action) ? undefined : before);
  expect((await verifyAutomaticShares(inventory, options)).size).toBe(0);
  expect(moved()).toBeUndefined();
});

it('an exclusion or off addressed to the old ID still reaches the moved share', async () => {
  const { box, moved, inventory, target, options, sid } = await reboot();
  await verifyAutomaticShares(inventory, options);
  expect(setSessionExcluded(sid, box).ok).toBe(true);
  expect(withShareGateDecision({ ...box, ...moved()! }, vi.fn()).allowed).toBe(false);
  expect(await isConversationAllowed({ ...box, ...moved()! })).toBe(false);
  expect((await verifyAutomaticShares(inventory, options)).size).toBe(0);
  expect(clearShareOptIn(sid, box)).toMatchObject({ ok: true, removed: true, sessionId: target });
  expect(moved()).toBeUndefined();
});

it.each([publicLink, createCatalogueProjector])('watch %# reads a moved share and closes it with an exclusion of the old ID', async projector => {
  const { box, moved, inventory, target, options, sid } = await reboot();
  await verifyAutomaticShares(inventory, options);
  const link = projector({ ...box, readPresences: () => [], pollIntervalMs: 10, readNativeInventory: options.read });
  const unavailable = vi.fn();
  link.onUnavailable(unavailable);
  link.startWatch(() => {});
  try {
    const row = () => link.getProjection()?.rows.find(item => item.sessionId === target);
    await vi.waitFor(() => expect(row()).toMatchObject({ operable: true, shareRevision: moved()!.shareRevision }));
    expect((await link.resolveOpen(target)).ok).toBe(true);
    expect(setSessionExcluded(sid, box).ok).toBe(true);
    expect(link.withShareAllowed(target, vi.fn())).toEqual({ allowed: false, reason: 'excluded' });
    if (projector === publicLink) await vi.waitFor(() => expect(row()?.excluded).toBe(true));
    await vi.waitFor(() => expect(unavailable).toHaveBeenCalledWith(expect.objectContaining({ sid: target, reason: 'excluded' })));
    expect(await link.resolveOpen(target)).toEqual({ ok: false, sid: target, reason: 'excluded' });
  } finally { link.stopWatch(); }
});

it('publishes only the new sid and drops it on a second live owner', async () => {
  const { box, inventory, target, options, sid, owner } = await reboot();
  const withheld = vi.fn();
  const catalogue = createCatalogueProjector({ ...box, readPresences: () => [], pollIntervalMs: 10,
    coalesceWindowMs: 0, readNativeInventory: options.read, findConversation: options.find,
    automatic: { selected: options.current, withheld } });
  catalogue.startWatch(() => {});
  try {
    await vi.waitFor(() => expect(withheld).toHaveBeenCalledWith(0));
    expect(catalogue.getProjection()?.rows.map(row => row.sessionId)).toEqual([target]);
    expect((await catalogue.resolveOpen(sid)).ok).toBe(false);
    expect((await catalogue.resolveOpen(target)).ok).toBe(true);
    inventory.sessions.push({ ...owner, id: 'another', pid: 777 });
    await vi.waitFor(() => expect(withheld).toHaveBeenCalledWith(1));
    expect(catalogue.getProjection()?.rows).toEqual([]);
    expect((await catalogue.resolveOpen(target)).ok).toBe(false);
  } finally { catalogue.stopWatch(); }
});

it('explains a resume outside the native host and clears that reason on its return', async () => {
  const { box, inventory, owner, options } = await reboot();
  inventory.sessions = [];
  writeLinkStatusFile(box.root, { state: 'ready', clockQualified: true });
  const line = () => remoteControlStatusLine(readRemoteControlStatus(box));
  const catalogue = createCatalogueProjector({ ...box, readPresences: () => [], pollIntervalMs: 10,
    coalesceWindowMs: 0, readNativeInventory: options.read, findConversation: options.find,
    automatic: { selected: options.current, withheld: (withheldShares, noNative) => {
      writeLinkStatusFile(box.root, { withheldShares, noNative });
    } } });
  catalogue.startWatch(() => {});
  try {
    await vi.waitFor(() => expect(line()).toContain('No native terminal is running, so these sessions stay private.'));
    inventory.sessions.push(owner);
    await vi.waitFor(() => expect(line()).not.toContain('not-shared'));
    expect(line()).not.toContain('No native terminal');
  } finally { catalogue.stopWatch(); }
});

it.each(['restart exclusion', 'withdrawal during index write', 'exclusion during index write'])('first snapshot after %s', async action => {
  const { box, target, options, sid } = await reboot();
  const link = createCatalogueProjector({ ...box, readPresences: () => [], pollIntervalMs: 60_000,
    readNativeInventory: options.read, findConversation: options.find,
    automatic: { selected: options.current, withheld: vi.fn() } });
  const unavailable = vi.fn();
  link.onUnavailable(unavailable);
  const write = exclusions.writeCatalogueIdsIndex;
  const index = vi.spyOn(exclusions, 'writeCatalogueIdsIndex');
  try {
    link.startWatch(() => {});
    await vi.waitFor(() => expect(link.getProjection()?.rows[0]?.sessionId).toBe(target));
    expect((await link.resolveOpen(target)).ok).toBe(true);
    link.stopWatch();
    unavailable.mockClear();
    if (action === 'restart exclusion') expect(setSessionExcluded(sid, box).ok).toBe(true);
    else index.mockImplementationOnce((...args) => {
      if (action === 'exclusion during index write') expect(setSessionExcluded(sid, box).ok).toBe(true);
      else expect(clearShareOptIn(target, box).ok).toBe(true);
      return write(...args);
    });
    link.startWatch(() => {});
    await vi.waitFor(() => expect(link.getProjection()).toBeTruthy());
    if (action === 'restart exclusion') {
      expect(unavailable).toHaveBeenCalledWith(expect.objectContaining({ sid: target, reason: 'excluded' }));
    } else {
      expect(index).toHaveBeenCalledTimes(2);
      expect(link.getProjection()?.rows).toEqual([]);
    }
  } finally { link.stopWatch(); index.mockRestore(); }
});
