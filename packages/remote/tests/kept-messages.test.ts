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
  messageKeyDigest, remotePersonMark, restoredArrivalCheck, sessionDigest, type KeptMessageRecord,
} from '../src/ui/chat/drafts.ts';
import { flow, mockDigest } from './fixtures/ui/site.ts';
import { commands, type Reach } from '../src/ui/chat/commands.ts';
import type { CatalogueRow } from '../src/catalogue/read-model.ts';
import type { Message } from '../src/ui/chat/model.ts';
import type { KeptBackend } from '../../site-header/src/kept.ts';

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

test('browser tab keeps nothing and terminal drafts never touch kept storage', async (t) => {
  mockDigest(t);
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
  const terminal = commands(baseRow.sid, fetch, mockTerminal(), entry.terminal, () => ({
    state: 'live', capabilities: undefined, requests: 0, waiting: false, turn: undefined,
  }), () => {}, () => {});
  terminal.edit('sudo secret-command');
  terminal.dispose();
  await appDrafts.flushAll();
  assert.equal(backend.data.texts.size, 0);
  // Owner never holds an email address, and texts never hold raw session identifiers.
  const owner = backend.data.owner.get('current') as { displayName: string | null };
  assert.equal(owner.displayName, null);
  entry.conversation.kept!.edited('conversation message');
  await flow();
  await appDrafts.flushAll();
  assert.equal(backend.data.texts.size, 1);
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

test('limits, 30-day expiry, clock rollback, person change, and per-site sign-out marks', async () => {
  const backend = createMemoryBackend();
  let t = 50_000_000;
  const personA = await remotePersonMark('tenant-1', 'user-a');
  const personB = await remotePersonMark('tenant-1', 'user-b');
  const store = openKeptStore({ installed: true, backend, channel: null, now: () => t });
  const drafts = createKeptDrafts({ kept: store, now: () => t, schedule: () => () => {} });
  await drafts.sync(personA, t + 8 * 3600_000);

  // Over 8 KiB is refused.
  const bigDigest = await sessionDigest('node-1', { ...baseRow, sid: 'big' });
  drafts.scheduleEdit(bigDigest, 'a'.repeat(REMOTE_DRAFT_MAX_BYTES + 1), 'Big');
  await drafts.flushAll();
  assert.equal(backend.data.texts.size, 0);

  // Up to 20 sessions are kept; the 21st is refused while existing updates stay allowed.
  for (let i = 0; i < REMOTE_DRAFT_MAX_SESSIONS; i++) {
    const d = await sessionDigest('node-1', { ...baseRow, sid: 's-' + i });
    drafts.scheduleEdit(d, 'msg ' + i, 'Session ' + i);
  }
  await drafts.flushAll();
  assert.equal(backend.data.texts.size, REMOTE_DRAFT_MAX_SESSIONS);
  const d21 = await sessionDigest('node-1', { ...baseRow, sid: 's-20' });
  drafts.scheduleEdit(d21, 'overflow', 'Overflow');
  await drafts.flushAll();
  assert.equal(backend.data.texts.size, REMOTE_DRAFT_MAX_SESSIONS);

  // Clock rollback over 5 min clears copies while keeping texts.
  backend.data.copies.set('c1', { x: 1 });
  t -= CLOCK_SKEW_MS + 1;
  await drafts.checkState();
  assert.equal(backend.data.copies.size, 0);
  assert.equal(backend.data.texts.size, REMOTE_DRAFT_MAX_SESSIONS);

  // After 30 days, expired records are swept on sync.
  t = 50_000_000 + REMOTE_DRAFT_EXPIRE_MS + 1;
  await drafts.sync(personA, t + 3600_000);
  assert.equal(drafts.list().length, 0);

  // Another person clears all texts atomically.
  const dKeep = await sessionDigest('node-1', baseRow);
  drafts.scheduleEdit(dKeep, 'private to A', 'Build review');
  await drafts.flushAll();
  assert.equal(backend.data.texts.size, 1);
  await drafts.sync(personB, t + 3600_000);
  assert.equal(backend.data.texts.size, 0);
  assert.equal(drafts.list().length, 0);

  // Pages and Remote pending sign-out marks use separate keys and never mix even on shared storage.
  const storage = fakeStorage();
  assert.notEqual(REMOTE_PENDING_SIGNOUT_KEY, PENDING_SIGNOUT_KEY);
  recordPendingSignOut({ person: personA, sessionEndsAt: 10_000 }, storage, PENDING_SIGNOUT_KEY);
  recordPendingSignOut({ person: personB, sessionEndsAt: 20_000 }, storage, REMOTE_PENDING_SIGNOUT_KEY);
  assert.equal(shouldFinishSignOut(readPendingSignOut(storage, PENDING_SIGNOUT_KEY)!, { person: personA, sessionEndsAt: 10_000 }), true);
  assert.equal(shouldFinishSignOut(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY)!, { person: personB, sessionEndsAt: 20_000 }), true);
  clearPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY);
  assert.equal(readPendingSignOut(storage, REMOTE_PENDING_SIGNOUT_KEY), null);
  assert.deepEqual(readPendingSignOut(storage, PENDING_SIGNOUT_KEY), { person: personA, sessionEndsAt: 10_000 });
  drafts.dispose();
  store.close();
});

test('arrivedInThread distinguishes messages sent before vs after the send moment', async () => {
  const mkUser = (key: string, text: string, createdAt?: number): Message => ({
    key, role: 'user', createdAt, version: '1', blocks: [{ type: 'text', key: 't', text, cut: false }],
  });
  const mkAssistant = (key: string, text: string): Message => ({
    key, role: 'assistant', version: '1', blocks: [{ type: 'text', key: 't', text, cut: false }],
  });
  const anchor = await messageKeyDigest('assistant:t1');
  const before = [mkUser('user:t1', 'continue', 5_000), mkAssistant('assistant:t1', 'done')];
  assert.equal(await arrivedInThread(before, { text: 'continue', leftAt: 10_000, afterDigest: anchor }), false);
  assert.equal(await arrivedInThread([mkAssistant('assistant:t2', 'continue')], { text: 'continue', leftAt: 10_000 }), false);
  const replayed = [mkUser('user:old', 'continue', 25_000)];
  assert.equal(await arrivedInThread(replayed, { text: 'continue', leftAt: 10_000 }), false);
  assert.equal(await arrivedInThread(replayed, { text: 'continue', leftAt: 10_000, afterDigest: anchor }), false);
  assert.equal(await arrivedInThread([...before, mkUser('user:t2', 'continue', 10_100)], { text: 'continue', leftAt: 10_000, afterDigest: anchor }), true);
  assert.equal(await arrivedInThread([mkUser('user:first', 'hello', 10_100)], { text: 'hello', leftAt: 10_000, wasEmpty: true }), true);
  const record = { text: 'continue', leftAt: 10_000, afterDigest: anchor };
  const check = restoredArrivalCheck();
  assert.equal(await check(before, record), false);
  assert.equal(check([...before], record), undefined);
  before[1].version = '2';
  assert.ok(check(before, record));
  assert.equal(await check([...before, mkUser('user:new', 'continue', 10_100)], record), true);
});

function tracedBackend() {
  const inner = createMemoryBackend();
  const log: string[] = [];
  const backend: KeptBackend & { readonly data: typeof inner.data; setRefuseWrites: typeof inner.setRefuseWrites } = {
    data: inner.data,
    get available() { return inner.available; },
    setRefuseWrites: (v) => inner.setRefuseWrites(v),
    async transaction(stores, mode, run, existingOnly) {
      const res = await inner.transaction(stores, mode, run, existingOnly);
      if (mode === 'readwrite' && stores.includes('texts')) log.push('tx:complete');
      return res;
    },
    close: () => inner.close(),
  };
  return { backend, log };
}

function mockTerminal(submit: Reach['submit'] = () => false): Reach {
  const lines = {};
  return {
    snapshot: () => ({
      mapped: true, ended: false, refused: false, view: 'v'.repeat(32), epoch: 7, writable: true,
      canAcquire: true, canRelease: true, take: 'control.take', unsure: false, catchingUp: false,
      send: 'send', lines, status: '', resting: true,
    }),
    withControl: (run) => run(), submit, interrupt: () => false, doubt() {}, acquire() {},
  };
}

test('direct HTTP send writes left transaction-complete before fetch, falls back on refusal, and settles', async (t) => {
  mockDigest(t);
  const { backend, log } = tracedBackend();
  const person = await remotePersonMark('tenant-1', 'user-1');
  const digest = await sessionDigest('node-1', baseRow);
  const store = openKeptStore({ installed: true, backend, channel: null, now: () => 5_000 });
  const keptDrafts = createKeptDrafts({ kept: store, now: () => 5_000, schedule: () => () => {} });
  await keptDrafts.sync(person, 90_000);
  const { conversation } = draftBook(() => {}, { kept: keptDrafts, titleOf: () => 'Build review' }).of('node-1', baseRow);
  let nextStatus = 200, refusing = false;
  const fetcher = (async (url: URL | RequestInfo, init?: RequestInit) => {
    log.push('fetch:' + String(url));
    const stored = backend.data.texts.get('remote-draft:' + digest) as KeptMessageRecord | undefined;
    if (!refusing) assert.equal(stored?.state, 'left', 'left must be committed before fetch');
    const inputId = new Headers(init?.headers).get('Idempotency-Key') ?? '';
    return new Response(JSON.stringify({ inputId, disposition: 'applied' }), { status: nextStatus });
  }) as typeof fetch;
  const ctrl = commands(baseRow.sid, fetcher, mockTerminal(), conversation, () => ({
    state: 'live', capabilities: { literalInput: 'installed-qualified', readyForInput: true, revision: 4 },
    requests: 0, waiting: false, turn: undefined, lastMessage: 'assistant:t1', empty: false,
  }), () => {}, () => {});

  ctrl.edit('Direct message'); ctrl.send('Direct message');
  await flow();
  assert.ok(log.indexOf('tx:complete') >= 0 && log.indexOf('tx:complete') < log.findIndex((e) => e.startsWith('fetch:')));
  assert.equal(backend.data.texts.size, 0, 'applied settles and removes record');

  nextStatus = 403;
  ctrl.edit('Refused message'); ctrl.send('Refused message');
  await flow();
  const afterRefusal = backend.data.texts.get('remote-draft:' + digest) as KeptMessageRecord;
  assert.deepEqual([afterRefusal?.state, afterRefusal?.text], ['draft', 'Refused message']);

  nextStatus = 500;
  ctrl.edit('Uncertain message'); ctrl.send('Uncertain message');
  await flow();
  assert.equal((backend.data.texts.get('remote-draft:' + digest) as KeptMessageRecord)?.state, 'left');
  ctrl.takeBack();

  refusing = true; backend.setRefuseWrites(true); nextStatus = 200;
  const fetchesBefore = log.filter((e) => e.startsWith('fetch:')).length;
  ctrl.edit('Fallback message'); ctrl.send('Fallback message');
  await flow();
  assert.equal(log.filter((e) => e.startsWith('fetch:')).length, fetchesBefore + 1);
  ctrl.dispose(); keptDrafts.dispose(); store.close();
});

test('terminal send writes left transaction-complete before submit, falls back on refusal, and settles', async (t) => {
  mockDigest(t);
  const { backend, log } = tracedBackend();
  const person = await remotePersonMark('tenant-1', 'user-1');
  const digest = await sessionDigest('node-1', baseRow);
  const store = openKeptStore({ installed: true, backend, channel: null, now: () => 6_000 });
  const keptDrafts = createKeptDrafts({ kept: store, now: () => 6_000, schedule: () => () => {} });
  await keptDrafts.sync(person, 90_000);
  const { conversation } = draftBook(() => {}, { kept: keptDrafts, titleOf: () => 'Build review' }).of('node-1', baseRow);
  let refusing = false;
  let lastDone: ((result: 'sent' | 'refused' | 'uncertain', reason?: string) => void) | undefined;
  const terminal = mockTerminal((text, done) => {
    log.push('submit:' + text);
    if (!refusing) assert.equal((backend.data.texts.get('remote-draft:' + digest) as KeptMessageRecord | undefined)?.state, 'left');
    lastDone = done;
    return true;
  });
  const ctrl = commands(baseRow.sid, (async () => new Response(null, { status: 404 })) as typeof fetch, terminal, conversation, () => ({
    state: 'live', capabilities: { literalInput: 'unavailable', readyForInput: true, revision: 4 },
    requests: 0, waiting: false, turn: undefined, plain: true, lastMessage: 'assistant:t1', empty: false,
  }), () => {}, () => {});

  ctrl.edit('Terminal hello'); ctrl.send('Terminal hello');
  await flow();
  assert.ok(log.indexOf('tx:complete') >= 0 && log.indexOf('tx:complete') < log.indexOf('submit:Terminal hello'));
  lastDone!('sent');
  await flow();
  assert.equal(backend.data.texts.size, 0, 'sent settles and deletes kept record');

  ctrl.edit('Terminal busy'); ctrl.send('Terminal busy');
  await flow();
  lastDone!('refused', 'session-busy');
  await flow();
  assert.equal((backend.data.texts.get('remote-draft:' + digest) as KeptMessageRecord)?.state, 'draft');

  refusing = true; backend.setRefuseWrites(true);
  ctrl.edit('Terminal fallback'); ctrl.send('Terminal fallback');
  await flow();
  assert.ok(log.includes('submit:Terminal fallback'));
  ctrl.dispose(); keptDrafts.dispose(); store.close();
});


test('the send deadline leaves a stalled write behind without restoring the answered message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const backend = createMemoryBackend();
  const store = openKeptStore({ installed: true, backend, channel: null, now: () => 5_000 });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const attempted = Promise.withResolvers<void>();
  const drafts = createKeptDrafts({ kept: {
    ...store,
    async putText(key, value, guard, count, accept, signal) {
      started.resolve();
      await release.promise;
      const result = await store.putText(key, value, guard, count, accept, signal);
      attempted.resolve();
      return result;
    },
  }, now: () => 5_000, schedule: () => () => {} });
  await drafts.sync('person', 90_000);
  const digest = await sessionDigest('node-1', baseRow);
  const draft = { text: 'Send despite storage', kept: {
    edited() {},
    markLeft: (text: string, _after?: string, _empty?: boolean, signal?: AbortSignal) =>
      drafts.markLeft(digest, text, 'Build review', undefined, true, signal),
    settled: () => drafts.settle(digest, 'applied', '', 'Build review'),
  } };
  let sends = 0;
  const ctrl = commands(baseRow.sid, async (_url, init) => {
    sends++;
    return Response.json({ inputId: new Headers(init?.headers).get('Idempotency-Key'), disposition: 'applied' });
  }, mockTerminal(), draft, () => ({
    state: 'live', capabilities: { literalInput: 'installed-qualified', readyForInput: true, revision: 4 },
    requests: 0, waiting: false, turn: undefined,
  }), () => {}, () => {});
  t.after(() => { ctrl.dispose(); drafts.dispose(); store.close(); });

  ctrl.send(draft.text);
  await started.promise;
  t.mock.timers.tick(499);
  assert.equal(sends, 0);
  t.mock.timers.tick(1);
  await flow();
  assert.equal(sends, 1);
  assert.equal(draft.text, '');
  release.resolve();
  await attempted.promise;
  assert.equal(backend.data.texts.size, 0);
});

test('file text waits for the kept write before submit and an attachment receipt settles it after remount', async () => {
  const mark = Promise.withResolvers<boolean>();
  const marked = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<void>();
  const settled: string[] = [];
  const draft: import('../src/ui/chat/drafts.ts').Draft = { text: 'Read this', kept: {
    edited() {},
    markLeft() { marked.resolve(); return mark.promise; },
    settled(outcome) { settled.push(outcome); },
  } };
  const files: import('../src/ui/chat/files.ts').FileOffer = { revision: 4, maxFiles: 4, maxBytes: 10 * 1024 * 1024, types: ['text'] };
  const context = () => ({
    state: 'live' as const, capabilities: { literalInput: 'unavailable', readyForInput: true, revision: 4 },
    requests: 0, waiting: false, turn: undefined, plain: true, files: { ...files, types: [...files.types] },
  });
  const current = context();
  const terminal = mockTerminal(() => { submitted.resolve(); return true; });
  const ctrl = commands(baseRow.sid, async () => Response.json(
    { file: 'f'.repeat(22), name: 'readme.txt' }, { status: 201 },
  ), terminal, draft, () => current, () => {}, () => {});
  await ctrl.addFiles([new File(['content'], 'readme.txt')], {} as Document);
  let didSubmit = false;
  void submitted.promise.then(() => { didSubmit = true; });
  ctrl.send(draft.text);
  await marked.promise;
  assert.equal(didSubmit, false);
  mark.resolve(true);
  await submitted.promise;
  ctrl.dispose();

  draft.sent = { doubt: true, fileEpoch: 7 };
  Object.assign(draft.deliveries!.at(-1)!, { status: 'unconfirmed', expected: 'Read this (attached: readme.txt )' });
  const remounted = commands(baseRow.sid, fetch, terminal, draft, () => current, () => {}, () => {});
  Object.assign(remounted.delivery!, { status: 'applied', echo: 'user:receipt' });
  remounted.restoreAttachmentReceipt();
  assert.equal(draft.text, '');
  assert.deepEqual(settled, ['applied']);
  remounted.dispose();
});

test('a kept write that committed before abort is recorded and broadcast by this window', async (t) => {
  const backend = createMemoryBackend();
  const channel = fakeChannel();
  const store = openKeptStore({ installed: true, backend, channel: channel.create(), now: () => 5_000 });
  const abort = new AbortController();
  const drafts = createKeptDrafts({
    kept: {
      ...store,
      async putText(key, value, guard, count, accept, signal) {
        const result = await store.putText(key, value, guard, count, accept, signal);
        abort.abort();
        return result;
      },
    },
    now: () => 5_000,
    schedule: () => () => {},
  });
  t.after(() => { drafts.dispose(); store.close(); });
  await drafts.sync('person', 90_000);
  const digest = await sessionDigest('node-1', baseRow);
  const saved = await drafts.markLeft(digest, 'Already committed', 'Build review', undefined, true, abort.signal);
  assert.equal(saved, true);
  assert.equal(drafts.get(digest)?.text, 'Already committed');
  assert.equal(drafts.hasWaiting(), true);
  assert.equal(channel.events.some((event) => event.type === 'texts-changed'), true);
});
