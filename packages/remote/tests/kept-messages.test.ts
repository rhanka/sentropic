import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLOCK_SKEW_MS, PENDING_SIGNOUT_KEY, clearPendingSignOut, createMemoryBackend,
  openKeptStore, readPendingSignOut, recordPendingSignOut, shouldFinishSignOut,
  type KeptBroadcast, type KeptChannel,
} from '../../site-header/src/kept.ts';
import {
  REMOTE_DRAFT_EXPIRE_MS, REMOTE_DRAFT_MAX_BYTES, REMOTE_DRAFT_MAX_SESSIONS,
  REMOTE_PENDING_SIGNOUT_KEY, arrivedInThread, createKeptDrafts, draftBook,
  messageKeyDigest, remotePersonMark, sessionDigest, type KeptMessageRecord,
} from '../src/ui/chat/drafts.ts';
import type { CatalogueRow } from '../src/catalogue/read-model.ts';
import type { Message } from '../src/ui/chat/model.ts';

const baseRow: CatalogueRow = {
  sid: 'session-1', name: 'Build review', operable: true, workStatus: 'idle',
  generation: '3', incarnation: 'inc-1', shareRevision: 'rev-1',
};

function fakeChannel(): { create(): KeptChannel; events: KeptBroadcast[] } {
  const listeners = new Set<(event: { data: unknown }) => void>();
  const events: KeptBroadcast[] = [];
  const create = (): KeptChannel => ({
    postMessage(message) { events.push(message); for (const fn of listeners) fn({ data: message }); },
    addEventListener(_type, listener) { listeners.add(listener); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
    close() {},
  });
  return { create, events };
}

function fakeStorage(): Storage {
  const bag = new Map<string, string>();
  return {
    get length() { return bag.size; },
    clear() { bag.clear(); },
    key(i: number) { return [...bag.keys()][i] ?? null; },
    getItem(k: string) { return bag.get(k) ?? null; },
    setItem(k: string, v: string) { bag.set(k, v); },
    removeItem(k: string) { bag.delete(k); },
  };
}

test('browser tab keeps nothing and terminal drafts never touch kept storage', async () => {
  const backend = createMemoryBackend();
  const tabKept = openKeptStore({ installed: false, backend, channel: null, now: () => 1_000 });
  const tabDrafts = createKeptDrafts({ kept: tabKept, now: () => 1_000 });
  const person = await remotePersonMark('tenant-1', 'user-1');
  assert.equal(await tabDrafts.sync(person, 9_000), null);
  const digest = await sessionDigest('node-1', baseRow);
  tabDrafts.scheduleEdit(digest, 'tab text', 'Build review');
  await tabDrafts.flushAll();
  assert.equal(tabDrafts.markLeft(digest, 'tab text', 'Build review'), undefined);
  assert.equal(backend.data.owner.size + backend.data.texts.size + backend.data.copies.size, 0);
  tabDrafts.dispose();
  tabKept.close();

  const appKept = openKeptStore({ installed: true, backend, channel: null, now: () => 1_000 });
  const appDrafts = createKeptDrafts({ kept: appKept, now: () => 1_000 });
  await appDrafts.sync(person, 9_000);
  const book = draftBook(() => {}, { kept: appDrafts, titleOf: () => 'Build review' });
  const entry = book.of('node-1', baseRow);
  assert.equal(entry.terminal.kept, undefined, 'terminal field has no persistence hooks');
  entry.terminal.text = 'sudo secret-command';
  await appDrafts.flushAll();
  assert.equal(backend.data.texts.size, 0);
  // Owner never holds an email address, and texts never hold raw session identifiers.
  const owner = backend.data.owner.get('current') as { displayName: string | null };
  assert.equal(owner.displayName, null);
  entry.conversation.kept!.edited('conversation message');
  await appDrafts.flushAll();
  const raw = JSON.stringify([...backend.data.texts.entries()]);
  for (const secret of ['node-1', 'session-1', 'inc-1', 'rev-1']) assert.equal(raw.includes(secret), false, secret);
  appDrafts.dispose();
  appKept.close();
});

test('session digest changes when any of node, sid, generation, incarnation or shareRevision changes', async () => {
  const base = await sessionDigest('node-1', baseRow);
  assert.match(base, /^[0-9a-f]{64}$/);
  for (const [label, nodeId, row] of [
    ['nodeId', 'node-2', baseRow],
    ['sid', 'node-1', { ...baseRow, sid: 'session-2' }],
    ['generation', 'node-1', { ...baseRow, generation: '4' }],
    ['incarnation', 'node-1', { ...baseRow, incarnation: 'inc-2' }],
    ['shareRevision', 'node-1', { ...baseRow, shareRevision: 'rev-2' }],
  ] as const) {
    assert.notEqual(await sessionDigest(nodeId, row), base, label);
  }
});

test('two windows: text is written by the window where typed and another window cannot overwrite with an older one', async () => {
  const backend = createMemoryBackend();
  const channel = fakeChannel();
  let t = 1_000;
  const person = await remotePersonMark('tenant-1', 'user-1');
  const digest = await sessionDigest('node-1', baseRow);

  const storeA = openKeptStore({ installed: true, backend, channel: channel.create(), now: () => t });
  const storeB = openKeptStore({ installed: true, backend, channel: channel.create(), now: () => t });
  const winA = createKeptDrafts({ kept: storeA, now: () => t, schedule: (_ms, fn) => { void fn; return () => {}; }, windowId: 'win-a' });
  const winB = createKeptDrafts({ kept: storeB, now: () => t, schedule: (_ms, fn) => { void fn; return () => {}; }, windowId: 'win-b' });
  await winA.sync(person, 90_000);
  await winB.sync(person, 90_000);

  // Window B types an older draft at t=1000, Window A types a newer draft at t=2000 and flushes first.
  t = 1_000;
  winB.scheduleEdit(digest, 'older from B', 'Build review');
  t = 2_000;
  winA.scheduleEdit(digest, 'newer from A', 'Build review');
  await winA.flushAll();
  // Window B flushing its older edit must not overwrite Window A.
  await winB.flushAll();
  const stored = backend.data.texts.get('remote-draft:' + digest) as KeptMessageRecord;
  assert.equal(stored.text, 'newer from A');
  assert.equal(stored.windowId, 'win-a');

  // An untouched window flushing on hide leaves Window A's text intact.
  const storeC = openKeptStore({ installed: true, backend, channel: channel.create(), now: () => t });
  const winC = createKeptDrafts({ kept: storeC, now: () => t, windowId: 'win-c' });
  await winC.sync(person, 90_000);
  await winC.flushAll();
  assert.equal((backend.data.texts.get('remote-draft:' + digest) as KeptMessageRecord).text, 'newer from A');

  // Erase in Window A prevents a late write from Window B.
  assert.equal(await storeA.erase(), true);
  assert.equal(winB.isActive(), false);
  assert.equal(backend.data.texts.size, 0);
  winA.dispose(); winB.dispose(); winC.dispose();
  storeA.close(); storeB.close(); storeC.close();
});

