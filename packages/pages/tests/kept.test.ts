import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLOCK_SKEW_MS, clearPendingSignOut, createMemoryBackend, openKeptStore,
  readPendingSignOut, recordPendingSignOut, shouldFinishSignOut,
  type KeptBroadcast, type KeptChannel,
} from '../../site-header/src/kept.ts';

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

test('person change clears texts and copies atomically, bumps generation, and broadcasts', async () => {
  const backend = createMemoryBackend();
  const { create, events } = fakeChannel();
  const t = 1_000_000;
  const store = openKeptStore({ installed: true, backend, channel: create(), now: () => t });
  const a = await store.syncOwner({ person: 'aaaa1111aaaa1111', displayName: 'Alice', sessionEndsAt: t + 3600_000 });
  assert.ok(a && !a.changed && a.generation === 1);
  assert.equal(await store.putText('k1', { body: 'hello' }, { person: 'aaaa1111aaaa1111', generation: a.generation }), 'written');
  assert.equal(await store.putCopy('p1', { html: 'x' }, { person: 'aaaa1111aaaa1111', generation: a.generation }), 'written');
  const b = await store.syncOwner({ person: 'bbbb2222bbbb2222', displayName: 'Bob', sessionEndsAt: t + 3600_000 });
  assert.ok(b && b.changed && b.copiesCleared && b.generation === 2);
  assert.deepEqual(await store.listTexts({ person: 'bbbb2222bbbb2222' }), []);
  assert.deepEqual(await store.listCopies({ person: 'bbbb2222bbbb2222' }), []);
  assert.equal(backend.data.texts.size + backend.data.copies.size, 0);
  assert.deepEqual(events.at(-1), { type: 'person-changed', generation: 2, person: 'bbbb2222bbbb2222' });
  store.close();
});

test('a late write after an erase leaves nothing in the store', async () => {
  const backend = createMemoryBackend();
  const { create, events } = fakeChannel();
  const store = openKeptStore({ installed: true, backend, channel: create(), now: () => 2_000_000 });
  const synced = await store.syncOwner({ person: 'aaaa1111aaaa1111', sessionEndsAt: 9_000_000 });
  assert.ok(synced);
  assert.equal(await store.putText('before', { body: 'old' }, { person: 'aaaa1111aaaa1111', generation: synced.generation }), 'written');
  const nextGen = await store.erase();
  assert.equal(nextGen, synced.generation + 1);
  assert.deepEqual(events.at(-1), { type: 'erased', generation: nextGen });
  assert.equal(await store.putText('late', { body: 'ghost' }, { person: 'aaaa1111aaaa1111', generation: synced.generation }), 'stale');
  assert.equal(await store.putCopy('late-copy', { html: 'x' }, { person: 'aaaa1111aaaa1111', generation: synced.generation }), 'stale');
  assert.equal(backend.data.texts.size + backend.data.copies.size, 0);
  store.close();
});

test('a browser tab keeps nothing and still erases shared storage on sign-out', async () => {
  const backend = createMemoryBackend();
  const app = openKeptStore({ installed: true, backend, channel: null, now: () => 3_000_000 });
  const tab = openKeptStore({ installed: false, backend, channel: null, now: () => 3_000_000 });
  assert.equal(await tab.syncOwner({ person: 'aaaa1111aaaa1111', sessionEndsAt: 9_000_000 }), null);
  assert.equal(await tab.putText('t1', { body: 'tab' }, { person: 'aaaa1111aaaa1111', generation: 1 }), 'refused');
  assert.equal(backend.data.owner.size + backend.data.texts.size, 0);
  const synced = await app.syncOwner({ person: 'aaaa1111aaaa1111', sessionEndsAt: 9_000_000 });
  assert.ok(synced);
  assert.equal(await app.putText('a1', { body: 'app' }, { person: 'aaaa1111aaaa1111', generation: synced.generation }), 'written');
  assert.deepEqual(await tab.listTexts({ person: 'aaaa1111aaaa1111' }), []);
  assert.equal(await tab.erase(), synced.generation + 1);
  assert.equal(backend.data.texts.size, 0);
  assert.equal(await app.putText('after', { body: 'late' }, { person: 'aaaa1111aaaa1111', generation: synced.generation }), 'stale');
  app.close();
  tab.close();
});

test('clock rollback over 5 minutes and session end clear copies while keeping texts', async () => {
  const backend = createMemoryBackend();
  let t = 10_000_000;
  const store = openKeptStore({ installed: true, backend, channel: null, now: () => t });
  const synced = await store.syncOwner({ person: 'aaaa1111aaaa1111', sessionEndsAt: t + 60_000 });
  assert.ok(synced);
  const guard = { person: 'aaaa1111aaaa1111', generation: synced.generation };
  assert.equal(await store.putText('c1', { body: 'keep me' }, guard), 'written');
  assert.equal(await store.putCopy('p1', { html: 'page' }, guard), 'written');

  // Within 5 minutes: copies stay.
  t -= CLOCK_SKEW_MS;
  const small = await store.checkState();
  assert.equal(small?.copiesCleared, false);
  assert.equal(backend.data.copies.size, 1);

  // Over 5 minutes earlier than lastSeenAt: copies erased, lastSeenAt preserved, texts kept.
  t = 10_000_000 - CLOCK_SKEW_MS - 1;
  const back = await store.checkState();
  assert.equal(back?.copiesCleared, true);
  assert.equal(back?.owner?.lastSeenAt, 10_000_000);
  assert.equal(backend.data.copies.size, 0);
  assert.equal(backend.data.texts.size, 1);

  // Session end reached: copies erased and expired reported, texts kept.
  assert.equal(await store.putCopy('p2', { html: 'page2' }, guard), 'written');
  t = 10_060_000;
  const ended = await store.checkState();
  assert.equal(ended?.expired, true);
  assert.equal(ended?.copiesCleared, true);
  assert.equal(backend.data.copies.size, 0);
  assert.equal(backend.data.texts.size, 1);
  store.close();
});

test('limits, store refusal, and offline sign-out mark matching', async () => {
  const backend = createMemoryBackend();
  const store = openKeptStore({ installed: true, backend, channel: null, now: () => 1_000 });
  const synced = await store.syncOwner({ person: 'aaaa1111aaaa1111', sessionEndsAt: 9_000 });
  assert.ok(synced);
  const guard = { person: 'aaaa1111aaaa1111', generation: synced.generation };
  assert.equal(await store.putText('a', 1, guard, 2), 'written');
  assert.equal(await store.putText('b', 2, guard, 2), 'written');
  assert.equal(await store.putText('c', 3, guard, 2), 'refused');
  assert.equal(await store.putText('a', 10, guard, 2), 'written', 'updating an existing key stays allowed');
  backend.setRefuseWrites(true);
  assert.equal(await store.putText('a', 11, guard), 'refused');

  const bag = new Map<string, string>();
  const storage = {
    getItem: (k: string) => bag.get(k) ?? null,
    setItem: (k: string, v: string) => { bag.set(k, v); },
    removeItem: (k: string) => { bag.delete(k); },
  } as unknown as Storage;
  recordPendingSignOut({ person: 'aaaa1111aaaa1111', sessionEndsAt: 5000 }, storage);
  const mark = readPendingSignOut(storage);
  assert.deepEqual(mark, { person: 'aaaa1111aaaa1111', sessionEndsAt: 5000 });
  assert.equal(shouldFinishSignOut(mark!, { person: 'aaaa1111aaaa1111', sessionEndsAt: 5000 }), true);
  assert.equal(shouldFinishSignOut(mark!, { person: 'aaaa1111aaaa1111', sessionEndsAt: 6000 }), false);
  assert.equal(shouldFinishSignOut(mark!, { person: 'bbbb2222bbbb2222', sessionEndsAt: 5000 }), false);
  assert.equal(shouldFinishSignOut(mark!, null), false);
  clearPendingSignOut(storage);
  assert.equal(readPendingSignOut(storage), null);
  store.close();
});
